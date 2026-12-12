/**
 * RICT CMMS — Absence / Late Request: per-student report (pure logic)
 *
 * Rolls the absence_requests rows up by student so an instructor can see, for
 * one student or a whole term, what is still owed, what is past due / missing
 * and what is closed. Nothing here reads or writes the database — it takes the
 * rows the page already loaded (useAbsenceRequests) and returns plain objects,
 * so the report can never disagree with the request cards:
 *
 *   work outcome   → workDueState()  (due / past_due / received / not_complete)
 *   archived       → isArchived()
 *   make-up week   → makeupWeekOf()  (week_start + 7 days)
 *
 * Only work a student FILED A REQUEST for is known here. An assignment that
 * is missing in D2L with no request is not in the CMMS.
 *
 * Each request lands in exactly one section, by its worst open item:
 *   'past_due'     work past its new due date and not received, OR approved
 *                  lab hours whose make-up week has ended without being
 *                  marked complete (same rule as Accountability check #19)
 *   'outstanding'  anything else still active: pending review, work due on a
 *                  future date, lab hours owed in a week that hasn't ended
 *   'closed'       archived — rejected, or work closed and lab time settled
 *
 * Exports
 *   semesterOf(dateStr)            'Fall 2026' | 'Spring 2027' | null
 *   semesterSortKey(label)         number, larger = later
 *   localDateStr(date)             'YYYY-MM-DD' (local)
 *   classKeyOf(request)            course_id || class_id || ''
 *   classifyRequest(request, now)  → { req, work, lab, section, receivedLate, … }
 *   workLabel(item) / labLabel(item) / originalDateLabel(item) / whatLabel(item)
 *   buildStudentReports(requests, { semester, classKey, now })
 *   classOptionsFor(requests, semester)
 *   grandTotals(reports)
 *   summaryExportRows(reports)
 *   requestExportRows(reports, { notesByRequest, includeNotes })
 *   SUMMARY_COLUMNS, SECTION_META
 *
 * Conventions honored
 *   - Date-only strings parsed with 'T00:00:00' (local); never toISOString()
 *   - Fake-UTC timestamps read through fakeUtcToLocalDate() / formatDueAt()
 *
 * File: src/lib/absenceStudentReport.js
 */

import {
  workDueState,
  isArchived,
  isLateSubmission,
  isNotYetTurnedIn,
  makeupWeekOf,
  mondayOf,
  fakeUtcToLocalDate,
  formatDueAt,
} from '@/hooks/useAbsenceRequests'

// ─── Date helpers ─────────────────────────────────────────────────────────────

function pad2(n) { return String(n).padStart(2, '0') }

export function localDateStr(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function dateOnly(v) {
  const s = String(v || '').substring(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null
}

function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00')
  if (isNaN(d.getTime())) return null
  d.setDate(d.getDate() + days)
  return localDateStr(d)
}

function fmtDate(dateStr) {
  const s = dateOnly(dateStr)
  if (!s) return ''
  const d = new Date(s + 'T00:00:00')
  if (isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
}

function fmtShort(dateStr) {
  const s = dateOnly(dateStr)
  if (!s) return ''
  const d = new Date(s + 'T00:00:00')
  if (isNaN(d.getTime())) return ''
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

export function fmtHoursNum(h) {
  const n = Number(h) || 0
  return String(parseFloat(n.toFixed(2)))   // 2.5, 2.25, 3 — never 2.50
}

/**
 * Semester label for a date-only string, matching the classes-table naming
 * convention ("Spring 2026"). RICT has no summer term: Jan–Jun = Spring,
 * Jul–Dec = Fall (Fall classes start in August; a late-August absence must
 * land in Fall).
 */
export function semesterOf(dateStr) {
  if (!dateStr) return null
  const d = new Date(String(dateStr).substring(0, 10) + 'T00:00:00')
  if (isNaN(d.getTime())) return null
  const season = d.getMonth() <= 5 ? 'Spring' : 'Fall'
  return `${season} ${d.getFullYear()}`
}

export function semesterSortKey(label) {
  if (!label) return 0
  const [season, year] = label.split(' ')
  const rank = season === 'Spring' ? 1 : season === 'Summer' ? 2 : 3
  return (parseInt(year, 10) || 0) * 10 + rank
}

export function classKeyOf(request) {
  return request?.course_id || request?.class_id || ''
}

// ─── One request ──────────────────────────────────────────────────────────────

export const SECTION_META = {
  past_due:    { label: 'Past due / missing', help: 'Work not received by its new due date, or lab hours not made up by the end of the make-up week.' },
  outstanding: { label: 'Outstanding now',    help: 'Still open: waiting for review, work due on a future date, or lab hours owed in a week that has not ended.' },
  closed:      { label: 'Closed',             help: 'Nothing left to do: rejected, or the work is closed and any lab time is complete.' },
}
export const SECTION_ORDER = ['past_due', 'outstanding', 'closed']

/**
 * Lab-time state for a request:
 *   'none'      nothing owed (not approved, or 0 hours)
 *   'complete'  make-up / lab time marked complete
 *   'owed'      approved hours, make-up week not over yet
 *   'overdue'   make-up week ended (its Sunday is before today), not complete
 */
function labStateOf(req, today) {
  const hrs = Number(req.hours_missed) || 0
  if (req.status !== 'Approved' || hrs <= 0) return { lab: 'none', makeupWeek: null }
  const week = dateOnly(req.week_start) || (dateOnly(req.absence_date) ? mondayOf(dateOnly(req.absence_date)) : null)
  const mk = week ? makeupWeekOf(week) : null
  if (req.makeup_complete) return { lab: 'complete', makeupWeek: mk }
  const sunday = mk ? addDays(mk, 6) : null
  return { lab: sunday && sunday < today ? 'overdue' : 'owed', makeupWeek: mk }
}

export function classifyRequest(req, now = new Date()) {
  const today = localDateStr(now)
  const late = isLateSubmission(req)
  const hours = Number(req.hours_missed) || 0
  const work = workDueState(req, now)
  const { lab, makeupWeek } = labStateOf(req, today)

  // Work marked received after its new due date (accepted late).
  let receivedLate = false
  if (work === 'received') {
    const due = fakeUtcToLocalDate(req.new_due_at)
    const got = fakeUtcToLocalDate(req.work_received_date)
    receivedLate = !!(due && got && got.getTime() > due.getTime())
  }

  let section
  if (req.status === 'Approved' && (work === 'past_due' || lab === 'overdue')) section = 'past_due'
  else if (isArchived(req, now)) section = 'closed'
  else section = 'outstanding'

  return {
    req, late, hours, work, lab, makeupWeek, receivedLate, section,
    pending: req.status === 'Pending',
    rejected: req.status === 'Rejected',
    notYetTurnedIn: isNotYetTurnedIn(req),
  }
}

/** Short text for the work column (text carries the meaning, never colour). */
export function workLabel(item) {
  const { req, work, receivedLate } = item
  if (req.status === 'Pending') return 'Waiting for review'
  if (req.status === 'Rejected') return 'Request rejected'
  switch (work) {
    case 'due':          return `Due ${formatDueAt(req.new_due_at)}`
    case 'past_due':     return `Past due — not received (was due ${formatDueAt(req.new_due_at)}), score 0`
    case 'not_complete': return 'Not complete — score 0, no longer accepted'
    case 'received': {
      const got = fakeUtcToLocalDate(req.work_received_date)
      const when = got ? ` ${fmtShort(localDateStr(got))}` : ''
      return receivedLate ? `Received${when} — after the new due date` : `Received${when}`
    }
    default:             return 'No work due'
  }
}

/** Short text for the lab-time column. */
export function labLabel(item) {
  const { req, lab, hours, makeupWeek, late } = item
  const h = `${fmtHoursNum(hours)} h`
  if (lab === 'none') {
    if (hours > 0 && req.status === 'Pending') return `${h} ${late ? 'requested' : 'missed'} — waiting for review`
    if (hours > 0 && req.status === 'Rejected') return `${h} ${late ? 'requested' : 'missed'} — not approved`
    return 'None'
  }
  const wk = makeupWeek ? `week of ${fmtShort(makeupWeek)}` : 'following week'
  if (lab === 'complete') return `${h} complete`
  if (lab === 'overdue')  return `${h} not made up — ${wk} has ended`
  return `${h} owed — ${wk}`
}

/** What the request is about: the assignment, or the absence. */
export function whatLabel(item) {
  const { req, late } = item
  if (late) return req.assignment_name || 'Late submission'
  return `Absence ${fmtDate(req.absence_date)}`
}

/** The original date: assignment due date (late) or absence date. */
export function originalDateLabel(item) {
  const { req, late } = item
  return late ? fmtDate(req.due_date) : fmtDate(req.absence_date)
}

/** When the late work was turned in / asked about (late submissions only). */
export function submittedLabel(item) {
  const { req, late, notYetTurnedIn } = item
  if (!late) return ''
  return notYetTurnedIn ? `Asked ${fmtDate(req.absence_date)} — not yet turned in` : `Turned in ${fmtDate(req.absence_date)}`
}

// ─── Roll-up by student ───────────────────────────────────────────────────────

function emptyTotals() {
  return {
    requests: 0,
    absences: 0, hoursMissed: 0,
    lateSubs: 0,
    pending: 0,
    workOpen: 0, pastDue: 0, notComplete: 0, received: 0, receivedLate: 0,
    labOwedHours: 0, labOverdueHours: 0, labOverdueCount: 0,
    deductions: 0, waived: 0,
    rejected: 0,
    openItems: 0,      // requests in 'outstanding' + 'past_due'
    missingItems: 0,   // requests in 'past_due'
  }
}

function addToTotals(t, item) {
  const { req, late, hours, work, lab, section } = item
  t.requests += 1
  if (req.status === 'Rejected') t.rejected += 1
  else if (late) t.lateSubs += 1
  else { t.absences += 1; t.hoursMissed += hours }
  if (req.status === 'Pending') t.pending += 1
  if (work === 'due') t.workOpen += 1
  if (work === 'past_due') t.pastDue += 1
  if (work === 'not_complete') t.notComplete += 1
  if (work === 'received') { t.received += 1; if (item.receivedLate) t.receivedLate += 1 }
  if (lab === 'owed' || lab === 'overdue') t.labOwedHours += hours
  if (lab === 'overdue') { t.labOverdueHours += hours; t.labOverdueCount += 1 }
  if (req.status === 'Approved' && req.deduction_status === 'Waived') t.waived += 1
  else if (req.status === 'Approved' && req.deduction_status) t.deductions += 1
  if (section !== 'closed') t.openItems += 1
  if (section === 'past_due') t.missingItems += 1
}

function lastNameKey(name) {
  const parts = String(name || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!parts.length) return ''
  return `${parts[parts.length - 1]} ${parts.slice(0, -1).join(' ')}`
}

/**
 * @param {object[]} requests   absence_requests rows
 * @param {object}   opts
 * @param {string}   [opts.semester]  'Fall 2026' | 'All'
 * @param {string}   [opts.classKey]  course_id / class_id | 'All'
 * @param {Date}     [opts.now]
 * @returns {{ key, email, name, items, sections, totals }[]} sorted by last name
 */
export function buildStudentReports(requests, { semester = 'All', classKey = 'All', now = new Date() } = {}) {
  const byStudent = new Map()
  for (const req of requests || []) {
    if (semester !== 'All' && semesterOf(req.absence_date) !== semester) continue
    if (classKey !== 'All' && classKeyOf(req) !== classKey) continue
    const key = String(req.user_email || req.user_id || '').toLowerCase()
    if (!key) continue
    let s = byStudent.get(key)
    if (!s) {
      s = { key, email: req.user_email || '', name: req.user_name || req.user_email || '', items: [], totals: emptyTotals() }
      byStudent.set(key, s)
    }
    if (!s.name && req.user_name) s.name = req.user_name
    const item = classifyRequest(req, now)
    s.items.push(item)
    addToTotals(s.totals, item)
  }
  const out = [...byStudent.values()]
  for (const s of out) {
    // Oldest first inside a student so the story reads in order.
    s.items.sort((a, b) =>
      String(a.req.absence_date || '').localeCompare(String(b.req.absence_date || '')) ||
      String(a.req.created_at || '').localeCompare(String(b.req.created_at || '')))
    s.sections = { past_due: [], outstanding: [], closed: [] }
    for (const it of s.items) s.sections[it.section].push(it)
  }
  out.sort((a, b) => lastNameKey(a.name).localeCompare(lastNameKey(b.name)) || a.key.localeCompare(b.key))
  return out
}

/** Classes that have at least one request in the term (for the class filter). */
export function classOptionsFor(requests, semester = 'All') {
  const set = new Set()
  for (const req of requests || []) {
    if (semester !== 'All' && semesterOf(req.absence_date) !== semester) continue
    const k = classKeyOf(req)
    if (k) set.add(k)
  }
  return [...set].sort()
}

export function grandTotals(reports) {
  const t = emptyTotals()
  for (const s of reports || []) {
    for (const k of Object.keys(t)) t[k] += s.totals[k] || 0
  }
  return t
}

// ─── Table / export shape ─────────────────────────────────────────────────────

/** Summary table columns (one row per student). `hours` columns show 1 decimal max. */
export const SUMMARY_COLUMNS = [
  { key: 'absences',        label: 'Absences',        full: 'Absence requests (not counting rejected)' },
  { key: 'hoursMissed',     label: 'Hrs missed',      full: 'Lab hours missed on those absences', hours: true },
  { key: 'labOwedHours',    label: 'Lab hrs owed',    full: 'Approved lab hours not yet marked complete', hours: true },
  { key: 'labOverdueHours', label: 'Lab hrs overdue', full: 'Of those, hours whose make-up week has ended', hours: true, flag: true },
  { key: 'lateSubs',        label: 'Late subs',       full: 'Late-submission requests (not counting rejected)' },
  { key: 'workOpen',        label: 'Work open',       full: 'Work due on a date that has not passed yet' },
  { key: 'pastDue',         label: 'Past due',        full: 'Work past its new due date and not received — score 0', flag: true },
  { key: 'notComplete',     label: 'Not complete',    full: 'Work closed as not complete — score 0, no longer accepted', flag: true },
  { key: 'received',        label: 'Received',        full: 'Work marked received' },
  { key: 'deductions',      label: '20% ded.',        full: 'Approved with the 20% deduction' },
  { key: 'waived',          label: 'Waived',          full: 'Approved with the deduction waived' },
  { key: 'pending',         label: 'Pending',         full: 'Requests waiting for review' },
]

function cellValue(totals, col) {
  const v = totals[col.key] || 0
  return col.hours ? Number(fmtHoursNum(v)) : v
}

/** Array-of-arrays for CSV / Excel: one row per student + a totals row. */
export function summaryExportRows(reports) {
  const header = ['Student', 'Email', ...SUMMARY_COLUMNS.map(c => c.full), 'Rejected requests', 'Open requests']
  const rows = (reports || []).map(s => [
    s.name, s.email, ...SUMMARY_COLUMNS.map(c => cellValue(s.totals, c)), s.totals.rejected, s.totals.openItems,
  ])
  const g = grandTotals(reports)
  return [header, ...rows, ['All students', '', ...SUMMARY_COLUMNS.map(c => cellValue(g, c)), g.rejected, g.openItems]]
}

/** Array-of-arrays for CSV / Excel: one row per request. */
export function requestExportRows(reports, { notesByRequest = {}, includeNotes = false } = {}) {
  const header = [
    'Student', 'Email', 'Request ID', 'Section', 'Type', 'Class', 'Assignment / absence',
    'Original due / absence date', 'Turned in / asked', 'Lab hours', 'Status', 'Deduction',
    'New due date', 'Work', 'Lab time', 'Reason', 'Plan', 'Decision notes',
  ]
  if (includeNotes) header.push('Instructor-only notes')
  const rows = []
  for (const s of reports || []) {
    for (const key of SECTION_ORDER) {
      for (const it of s.sections[key]) {
        const r = it.req
        const row = [
          s.name, s.email, r.request_id || '', SECTION_META[key].label,
          it.late ? 'Late submission' : 'Absence', classKeyOf(r), whatLabel(it),
          originalDateLabel(it), submittedLabel(it), Number(fmtHoursNum(it.hours)), r.status || '',
          r.status === 'Approved' ? (r.deduction_status || '') : '',
          r.status === 'Approved' && r.new_due_at ? formatDueAt(r.new_due_at) : '',
          workLabel(it), labLabel(it), r.reason || '', r.makeup_plan || '',
          r.status === 'Rejected' ? (r.rejection_reason || '') : (r.review_notes || ''),
        ]
        if (includeNotes) {
          row.push((notesByRequest[r.request_id] || [])
            .map(n => `${n.created_by || 'Instructor'}: ${n.note}`).join(' | '))
        }
        rows.push(row)
      }
    }
  }
  return [header, ...rows]
}
