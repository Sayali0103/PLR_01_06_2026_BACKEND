import express from 'express'
import Application from '../models/Application.js'
import InterviewBatch from '../models/InterviewBatch.js'
import { interviewers } from '../config/interviewers.js'
import { getRoleMeetLink, getRoleKey } from '../config/meetLinks.js'
import { adminAuth } from '../middleware/auth.js'
import { handleUploadError, uploadFields } from '../middleware/upload.js'
import { appendApplicationToSheet } from '../googleSheets.js'
import { sendApplicationEmails, sendInterviewScheduledEmail, sendInterviewAssignmentEmail, sendInterviewRescheduledEmail, sendInterviewAssignmentRescheduledEmail, sendInterviewCancelledEmail, sendInterviewAssignmentCancelledEmail, sendInterviewRoundEmail } from '../services/mailService.js'
import { removeLocalUpload, uploadApplicationFileToDrive } from '../services/driveService.js'

const router = express.Router()
const DAILY_INTERVIEW_LIMIT_PER_ROLE = 10

router.post('/send-interview-round-email', adminAuth, async (req, res) => {
  const candidates = Array.isArray(req.body.candidates) ? req.body.candidates : [{ name: req.body.name, email: req.body.email }]
  const role = String(req.body.role || '').replace(/\s+/g, ' ').trim()
  const date = String(req.body.date || '').trim()
  const time = String(req.body.time || '').trim()
  const endTime = String(req.body.endTime || '').trim()
  const requestedMode = String(req.body.mode || '').trim()
  const mode = requestedMode === 'offline' ? 'in-person' : requestedMode
  const details = String(req.body.details || '').trim()
  const meetingLink = String(req.body.meetingLink || '').trim()
  const address = String(req.body.address || '').trim()
  const mapsLink = String(req.body.mapsLink || '').trim()
  const instructions = String(req.body.instructions || '').trim()
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 100 || candidates.some(candidate => !candidate || !String(candidate.name || '').trim() || String(candidate.name).length > 120 || !/^\S+@\S+\.\S+$/.test(String(candidate.email || '').trim()) || String(candidate.email).length > 160) || !role || role.length > 120 || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time) || !/^\d{2}:\d{2}$/.test(endTime) || endTime <= time || !['online', 'in-person'].includes(mode) || details.length > 2000 || meetingLink.length > 500 || address.length > 1000 || mapsLink.length > 500 || instructions.length > 5000 || (mode === 'online' && !/^https:\/\//i.test(meetingLink)) || (mode === 'in-person' && (!address || !/^https:\/\//i.test(mapsLink)))) {
    return res.status(400).json({ error: 'Check the recipient list and complete the role, date, reporting time range (end after start), and interview details.' })
  }
  try {
    const results = []
    for (const candidate of candidates) {
      try {
        await sendInterviewRoundEmail({ ...candidate, role, date, time, endTime, mode, details, meetingLink, address, mapsLink, instructions })
        results.push({ name: candidate.name, email: candidate.email, sent: true })
      } catch (err) {
        results.push({ name: candidate.name, email: candidate.email, sent: false, error: err.message || 'Unable to send email.' })
      }
    }
    res.json({ results, sent: results.filter(result => result.sent).length, failed: results.filter(result => !result.sent).length })
  } catch (err) {
    res.status(502).json({ error: err.message || 'Unable to send interview email.' })
  }
})

function roleCapacityError(roleKey, scheduledCount, requestedCount = 1) {
  const remaining = Math.max(0, DAILY_INTERVIEW_LIMIT_PER_ROLE - scheduledCount)
  return requestedCount > remaining
    ? `Only ${remaining} ${roleKey} interview slot(s) remain for this date.`
    : null
}

async function sendApplicationEmailsSafely(application) {
  try {
    await sendApplicationEmails(application)
  } catch (err) {
    console.error('Application email error:', err.message)
  }
}

function queueApplicationDelivery(application) {
  setImmediate(() => {
    appendApplicationToSheet(application).catch(err =>
      console.error('Sheet append error:', err.message)
    )
    sendApplicationEmailsSafely(application)
  })
}

async function uploadFilesToDrive(files = {}) {
  const resumeFile = files.attachment?.[0]
  const projectFile = files.project?.[0]

  try {
    const [resumeDriveFile, projectDriveFile] = await Promise.all([
      uploadApplicationFileToDrive(resumeFile, 'resume'),
      uploadApplicationFileToDrive(projectFile, 'project'),
    ])

    return { resumeFile, projectFile, resumeDriveFile, projectDriveFile }
  } finally {
    await Promise.all([
      removeLocalUpload(resumeFile),
      removeLocalUpload(projectFile),
    ])
  }
}

router.post('/apply', uploadFields, handleUploadError, async (req, res) => {
  try {
    const { resumeFile, projectFile, resumeDriveFile, projectDriveFile } = await uploadFilesToDrive(req.files)

    // save to DB
    const application = await Application.create({
      ...req.body,
      currentlyEmployed: req.body.currentlyEmployed === 'true',
      attachmentFileName: resumeFile?.filename || '',
      attachmentDriveFileId: resumeDriveFile?.id || '',
      attachmentDriveLink: resumeDriveFile?.webViewLink || '',
      projectFileName: projectFile?.filename || '',
      projectDriveFileId: projectDriveFile?.id || '',
      projectDriveLink: projectDriveFile?.webViewLink || '',
    })

    res.status(201).json({ success: true })
    queueApplicationDelivery(application)
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// POST submit application (public)
router.post('/', uploadFields, handleUploadError, async (req, res) => {
  try {
    const {
      jobId, jobTitle, applicantType,
      firstName, middleName, lastName,
      dob, phone, email,
      currentLocation,
      currentlyEmployed,
      employerDetails,
    } = req.body

    if (!jobId || !jobTitle || !applicantType || !firstName || !lastName || !dob || !phone || !email) {
      return res.status(400).json({ error: 'Missing required fields' })
    }

    const { resumeFile, projectFile, resumeDriveFile, projectDriveFile } = await uploadFilesToDrive(req.files)

    const application = new Application({
      jobId, jobTitle, applicantType,
      firstName, middleName: middleName || '', lastName,
      dob, phone, email,
      currentLocation: currentLocation || '',
      currentlyEmployed: currentlyEmployed === 'true',
      employerDetails: employerDetails || '',
      attachmentFileName: resumeFile?.filename || '',
      attachmentDriveFileId: resumeDriveFile?.id || '',
      attachmentDriveLink: resumeDriveFile?.webViewLink || '',
      projectFileName: projectFile?.filename || '',
      projectDriveFileId: projectDriveFile?.id || '',
      projectDriveLink: projectDriveFile?.webViewLink || '',
    })

    await application.save()

    res.status(201).json({ message: 'Application submitted successfully' })
    queueApplicationDelivery(application)
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// GET all applications (admin only)
router.get('/', adminAuth, async (req, res) => {
  try {
    const apps = await Application.find()
      .populate('jobId', 'title dept')
      .sort({ createdAt: -1 })
    res.json(apps)
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch applications' })
  }
})

router.get('/interviewers', adminAuth, (req, res) => {
  res.json(interviewers)
})

// Schedule a single Thursday/Sunday interview batch. The 3–5 PM IST window is fixed for every candidate.
router.post('/schedule-interviews', adminAuth, async (req, res) => {
  const { applicationIds, date, assignments } = req.body
  if (!Array.isArray(applicationIds) || applicationIds.length < 1) {
    return res.status(400).json({ error: 'Select at least one candidate.' })
  }
  if (new Set(applicationIds).size !== applicationIds.length || !/^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
    return res.status(400).json({ error: 'Provide unique candidates and a valid interview date.' })
  }
  if (!Array.isArray(assignments) || assignments.length !== applicationIds.length) {
    return res.status(400).json({ error: 'Assign interviewer(s) to every candidate.' })
  }

  const normalizedAssignments = assignments.map(assignment => {
    const interviewerEmails = Array.isArray(assignment.interviewerEmails)
      ? assignment.interviewerEmails.map(email => String(email || '').trim().toLowerCase()).filter(Boolean)
      : typeof assignment.interviewerEmail === 'string'
      ? [assignment.interviewerEmail.trim().toLowerCase()]
      : []
    return { applicationId: assignment.applicationId, interviewerEmails }
  })

  if (normalizedAssignments.some(item => !item.applicationId || item.interviewerEmails.length === 0)) {
    return res.status(400).json({ error: 'Assign interviewer(s) to every selected candidate.' })
  }

  const assignmentMap = new Map(normalizedAssignments.map(item => [item.applicationId, item.interviewerEmails]))
  if (assignmentMap.size !== applicationIds.length || applicationIds.some(id => !assignmentMap.has(id))) {
    return res.status(400).json({ error: 'Assign interviewer(s) to every selected candidate.' })
  }

  const [year, month, day] = date.split('-').map(Number)
  const interviewDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  if (![0, 4].includes(interviewDay)) {
    return res.status(400).json({ error: 'Interviews may only be scheduled on Thursday or Sunday.' })
  }

  const slotStart = new Date(`${date}T15:00:00+05:30`)
  const slotEnd = new Date(`${date}T17:00:00+05:30`)
  const now = new Date()
  if (slotStart <= now) {
    return res.status(400).json({ error: 'Interviews must be scheduled for a future date.' })
  }

  try {
    const applications = await Application.find({ _id: { $in: applicationIds } })
    if (applications.length !== applicationIds.length) {
      return res.status(404).json({ error: 'One or more applications no longer exist.' })
    }
    if (applications.some(application => application.interview?.status === 'scheduled')) {
      return res.status(409).json({ error: 'A selected candidate already has a scheduled interview.' })
    }

    const existingBatch = await InterviewBatch.findOne({ interviewDate: date })
    const existingIds = existingBatch ? existingBatch.applicationIds.map(id => id.toString()) : []
    if (existingBatch && applicationIds.some(id => existingIds.includes(id))) {
      return res.status(400).json({ error: 'One or more selected candidates are already scheduled for this date.' })
    }

    const requestedByRole = new Map()
    for (const application of applications) {
      const roleKey = getRoleKey(application.jobTitle)
      if (!roleKey) return res.status(400).json({ error: `Unsupported role for ${application.jobTitle}.` })
      requestedByRole.set(roleKey, (requestedByRole.get(roleKey) || 0) + 1)
    }

    const scheduledOnDate = await Application.find({
      'interview.status': 'scheduled',
      'interview.startAt': { $gte: slotStart, $lt: new Date(slotStart.getTime() + 24 * 60 * 60 * 1000) },
    }).select('jobTitle')
    const scheduledByRole = new Map()
    for (const application of scheduledOnDate) {
      const roleKey = getRoleKey(application.jobTitle)
      if (roleKey) scheduledByRole.set(roleKey, (scheduledByRole.get(roleKey) || 0) + 1)
    }
    for (const [roleKey, requestedCount] of requestedByRole) {
      const error = roleCapacityError(roleKey, scheduledByRole.get(roleKey) || 0, requestedCount)
      if (error) return res.status(409).json({ error })
    }

    const candidateAssignments = applicationIds.map(id => ({
      application: applications.find(application => application._id.toString() === id),
      interviewerEmails: assignmentMap.get(id),
    }))

    const scheduled = []
    for (const item of candidateAssignments) {
      const { application, interviewerEmails } = item
      const interviewersForCandidate = interviewerEmails.map(email => {
        const interviewer = interviewers.find(person => person.email.toLowerCase() === email)
        return interviewer ? { name: interviewer.name, email: interviewer.email } : null
      })

      if (interviewersForCandidate.some(i => !i)) {
        return res.status(400).json({ error: 'One or more selected interviewers are invalid.' })
      }

      const meetLink = getRoleMeetLink(application.jobTitle)
      if (!meetLink) {
        return res.status(400).json({ error: `Unsupported role for ${application.jobTitle}.` })
      }

      if (getRoleKey(application.jobTitle) === 'electronics') {
        const requiredEmails = ['ypratik961@gmail.com', 'shantanudhotkar1@gmail.com']
        const assigned = interviewerEmails.map(String).map(email => email.toLowerCase())
        if (!requiredEmails.every(email => assigned.includes(email))) {
          return res.status(400).json({ error: 'Electronics candidates must be assigned to both Pratik and Shantanu.' })
        }
      }

      application.interview = {
        startAt: slotStart,
        endAt: slotEnd,
        timezone: 'Asia/Kolkata',
        meetLink,
        interviewers: interviewersForCandidate,
        interviewerName: interviewersForCandidate[0]?.name || '',
        interviewerEmail: interviewersForCandidate[0]?.email || '',
        status: 'scheduled',
        scheduledAt: new Date(),
      }
      await application.save()
      scheduled.push(application)
    }

    if (existingBatch) {
      existingBatch.applicationIds.push(...applicationIds)
      await existingBatch.save()
    } else {
      await InterviewBatch.create({ interviewDate: date, applicationIds })
    }

    const emailResults = await Promise.allSettled(scheduled.flatMap(application => [
      sendInterviewScheduledEmail(application),
      ...application.interview.interviewers.map(interviewer => sendInterviewAssignmentEmail(application, interviewer)),
    ]))
    const failedEmails = emailResults.filter(result => result.status === 'rejected').length

    res.status(201).json({ scheduled: scheduled.length, failedEmails })
  } catch (err) {
    console.error('Interview scheduling error:', err.message)
    res.status(400).json({ error: err.message || 'Unable to schedule interviews.' })
  }
})

// Edit a single application's interview (reschedule or change interviewer)
router.patch('/:id/edit-interview', adminAuth, async (req, res) => {
  const { date, interviewerEmails, interviewerEmail } = req.body
  if (!/^[\d]{4}-\d{2}-\d{2}$/.test(date || '')) {
    return res.status(400).json({ error: 'Provide a valid interview date.' })
  }

  const assignmentEmails = Array.isArray(interviewerEmails)
    ? interviewerEmails.map(email => String(email || '').trim().toLowerCase()).filter(Boolean)
    : typeof interviewerEmail === 'string'
      ? [interviewerEmail.trim().toLowerCase()]
      : []

  if (assignmentEmails.length === 0) {
    return res.status(400).json({ error: 'Assign interviewer(s) to this candidate.' })
  }

  const [year, month, day] = date.split('-').map(Number)
  const interviewDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  if (![0, 4].includes(interviewDay)) {
    return res.status(400).json({ error: 'Interviews may only be scheduled on Thursday or Sunday.' })
  }

  try {
    const application = await Application.findById(req.params.id)
    if (!application) return res.status(404).json({ error: 'Application not found.' })

    const interviewersForCandidate = assignmentEmails.map(email => {
      const interviewer = interviewers.find(p => p.email.toLowerCase() === email)
      return interviewer ? { name: interviewer.name, email: interviewer.email } : null
    })
    if (interviewersForCandidate.some(i => !i)) {
      return res.status(400).json({ error: 'One or more selected interviewers are invalid.' })
    }

    const roleKey = getRoleKey(application.jobTitle)
    if (roleKey === 'electronics') {
      const requiredEmails = ['ypratik961@gmail.com', 'shantanudhotkar1@gmail.com']
      if (!requiredEmails.every(email => assignmentEmails.includes(email))) {
        return res.status(400).json({ error: 'Electronics candidates must be assigned to both Pratik and Shantanu.' })
      }
    }

    const slotStart = new Date(`${date}T15:00:00+05:30`)
    const slotEnd = new Date(`${date}T17:00:00+05:30`)
    if (slotStart <= new Date()) {
      return res.status(400).json({ error: 'Interviews must be scheduled for a future date.' })
    }

    const meetLink = getRoleMeetLink(application.jobTitle)
    if (!meetLink) {
      return res.status(400).json({ error: `Unsupported role for ${application.jobTitle}.` })
    }

    const scheduledOnDate = await Application.find({
      'interview.status': 'scheduled',
      'interview.startAt': { $gte: slotStart, $lt: new Date(slotStart.getTime() + 24 * 60 * 60 * 1000) },
    }).select('_id jobTitle')
    const roleScheduledCount = scheduledOnDate.filter(candidate =>
      getRoleKey(candidate.jobTitle) === roleKey && candidate._id.toString() !== application._id.toString()
    ).length
    const capacityError = roleCapacityError(roleKey, roleScheduledCount)
    if (capacityError) return res.status(409).json({ error: capacityError })

    // Only remove the old batch after the new role's capacity has been confirmed.
    const oldBatch = await InterviewBatch.findOne({ applicationIds: application._id })
    if (oldBatch) {
      oldBatch.applicationIds = oldBatch.applicationIds.filter(id => id.toString() !== application._id.toString())
      await oldBatch.save()
    }

    const targetBatch = await InterviewBatch.findOne({ interviewDate: date })

    application.interview = {
      startAt: slotStart,
      endAt: slotEnd,
      timezone: 'Asia/Kolkata',
      meetLink,
      interviewers: interviewersForCandidate,
      interviewerName: interviewersForCandidate[0]?.name || '',
      interviewerEmail: interviewersForCandidate[0]?.email || '',
      status: 'scheduled',
      scheduledAt: new Date(),
    }
    await application.save()

    if (targetBatch) {
      if (!targetBatch.applicationIds.some(id => id.toString() === application._id.toString())) {
        targetBatch.applicationIds.push(application._id)
      }
      await targetBatch.save()
    } else {
      await InterviewBatch.create({ interviewDate: date, applicationIds: [application._id] })
    }

    await Promise.allSettled([
      sendInterviewRescheduledEmail(application),
      ...application.interview.interviewers.map(interviewer => sendInterviewAssignmentRescheduledEmail(application, interviewer)),
    ])

    res.json({ message: 'Interview updated successfully' })
  } catch (err) {
    console.error('Edit interview error:', err.message)
    res.status(400).json({ error: err.message || 'Unable to edit interview.' })
  }
})

// Cancel an interview for a single application
router.post('/:id/cancel-interview', adminAuth, async (req, res) => {
  try {
    const application = await Application.findById(req.params.id)
    if (!application || application.interview?.status !== 'scheduled') return res.status(404).json({ error: 'Scheduled interview not found for this application.' })

    const interviewer = { email: application.interview?.interviewerEmail, name: application.interview?.interviewerName }

    // Mark as cancelled
    application.interview = {
      ...application.interview,
      status: 'cancelled',
      cancelledAt: new Date(),
    }
    await application.save()

    // Remove from any batch that contains this application
    const batch = await InterviewBatch.findOne({ applicationIds: application._id })
    if (batch) {
      batch.applicationIds = batch.applicationIds.filter(id => id.toString() !== application._id.toString())
      await batch.save()
    }

    // Notify candidate and interviewer
    await Promise.allSettled([
      sendInterviewCancelledEmail(application),
      interviewer?.email ? sendInterviewAssignmentCancelledEmail(application, interviewer) : Promise.resolve(),
    ])

    res.json({ message: 'Interview cancelled' })
  } catch (err) {
    console.error('Cancel interview error:', err.message)
    res.status(400).json({ error: err.message || 'Unable to cancel interview.' })
  }
})

// PATCH update status (admin only)
router.patch('/:id/status', adminAuth, async (req, res) => {
  try {
    const app = await Application.findByIdAndUpdate(
      req.params.id, { status: req.body.status }, { new: true }
    )
    if (!app) return res.status(404).json({ error: 'Not found' })
    res.json(app)
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// DELETE application (admin only)
router.delete('/:id', adminAuth, async (req, res) => {
  try {
    await Application.findByIdAndDelete(req.params.id)
    res.json({ message: 'Deleted' })
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete' })
  }
})

export default router
