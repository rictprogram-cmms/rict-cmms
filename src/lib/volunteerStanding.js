// ═══════════════════════════════════════════════════════════════════════════════
// volunteerStanding — single source of truth for "where does this student
// stand on volunteer hours".
//
// Used by useVolunteerHours.js (student page + instructor overview) and
// accountabilityRules.js (Accountability Report check 31) so all three show
// the same standing. Pure functions: no React, no Supabase.
//
// THE RULES (decided 2026-12-14)
//   1. Hours are credited to a half by WHEN THEY WERE WORKED. An approved
//      entry punched before the second half starts is a 1st-half hour; on or
//      after that date it is a 2nd-half hour. (Before this, the 2nd half was
//      "total minus the first 5", so 3 h early + 5 h late showed 3 h / 5 h.)
//   2. Extra 1st-half hours carry FORWARD into the 2nd half (8 h early + 2 h
//      late = both halves met). Hours never carry backward.
//   3. A missed 1st half stays missed — later hours do not backfill it.
//   4. A student is Complete only when every half that applies to them is met.
//   5. The date the second half starts comes from the term calendar
//      (Settings → Terms, "Second 8 weeks start"); see volunteerWindow.js.
//   6. A student with no enrolled class that requires volunteer hours has no
//      requirement — overallStatus 'no_requirement', both halves N/A.
//
// Hours earned in the break before the term (summer / winter) fall before the
// second-half date, so they count toward the 1st half.
//
// Date strings are YYYY-MM-DD. time_clock.punch_in is a fake-UTC timestamp
// (local wall clock stored with +00), so its first 10 characters ARE the local
// date — never run it through new Date() / toISOString().
//
// File: src/lib/volunteerStanding.js
// ═══════════════════════════════════════════════════════════════════════════════

/** Days before the second half starts that an unmet 1st half reads "At Risk" (weeks 6–8). */
export const FIRST_HALF_AT_RISK_DAYS = 21
/** Days before the term ends that an unmet 2nd half reads "At Risk". */
export const SECOND_HALF_AT_RISK_DAYS = 14

const pad = n => String(n).padStart(2, '0')

/** YYYY-MM-DD for a local Date. */
export function localDateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function addDays(dateStr, n) {
  if (!dateStr) return ''
  const d = new Date(String(dateStr).substring(0, 10) + 'T00:00:00')
  if (Number.isNaN(d.getTime())) return ''
  d.setDate(d.getDate() + n)
  return localDateStr(d)
}

/** Round decimal hours to the nearest minute (kills float drift before comparing to a target). */
export function roundToMinute(h) {
  return Math.round((Number(h) || 0) * 60) / 60
}

/**
 * Legacy second-half date for when no term calendar entry covers the
 * semester: semester start + midpointWeek weeks (the Monday of week 9 when the
 * semester starts on a Monday and midpointWeek is 8).
 */
export function fallbackSecondHalfStart(semesterStart, midpointWeek) {
  if (!semesterStart || !midpointWeek) return ''
  return addDays(semesterStart, Number(midpointWeek) * 7)
}

/**
 * Which half of the semester a class falls in: 'first' | 'second' | 'full'.
 *   class ends before the second half starts      → first
 *   class starts on/after the second half starts  → second
 *   otherwise (spans both, or dates missing)      → full
 */
export function classPeriod(cls, secondHalfStart) {
  const start = String(cls?.start_date || '').substring(0, 10)
  const end = String(cls?.end_date || '').substring(0, 10)
  if (!start || !end || !secondHalfStart) return 'full'
  if (end < secondHalfStart) return 'first'
  if (start >= secondHalfStart) return 'second'
  return 'full'
}

/**
 * Which halves a student owes, from the qualifying classes they are enrolled in.
 * @param {string[]} studentCourseIds
 * @param {Array<{course_id:string, period:'first'|'second'|'full'}>} qualifyingClasses
 */
export function studentRequirement(studentCourseIds, qualifyingClasses) {
  const ids = studentCourseIds || []
  const enrolled = (qualifyingClasses || []).filter(c => ids.includes(c.course_id))
  if (enrolled.length === 0) return { hasRequirement: false, coversFirst: false, coversSecond: false }
  return {
    hasRequirement: true,
    coversFirst: enrolled.some(c => c.period === 'first' || c.period === 'full'),
    coversSecond: enrolled.some(c => c.period === 'second' || c.period === 'full'),
  }
}

/**
 * Split approved hours into the half they were worked in.
 * @param {Array<{punch_in:string, total_hours:number|string}>} rows  approved time_clock rows
 * @param {string} secondHalfStart  YYYY-MM-DD; when blank every hour is a 1st-half hour
 * @returns {{ first:number, second:number }}
 */
export function bucketHoursByHalf(rows, secondHalfStart) {
  let first = 0
  let second = 0
  ;(rows || []).forEach(r => {
    const h = parseFloat(r.total_hours) || 0
    const day = String(r.punch_in || '').substring(0, 10)
    if (secondHalfStart && day && day >= secondHalfStart) second += h
    else first += h
  })
  return { first, second }
}

/**
 * A student's volunteer standing.
 *
 * @param {Object} p
 * @param {number}  p.firstHalfWorked   approved hours worked before secondHalfStart (incl. the preceding break)
 * @param {number}  p.secondHalfWorked  approved hours worked on/after secondHalfStart
 * @param {number}  [p.pendingHours]    hours in pending requests (shown, never counted)
 * @param {boolean} p.hasRequirement
 * @param {boolean} p.coversFirst       a 1st-half requirement applies
 * @param {boolean} p.coversSecond      a 2nd-half requirement applies
 * @param {number}  p.hoursPerHalf      required hours per half (settings: volunteer_midpoint_hours)
 * @param {string}  p.secondHalfStart   YYYY-MM-DD
 * @param {string}  p.semesterEnd       YYYY-MM-DD — last day hours count
 * @param {string}  [p.today]           YYYY-MM-DD (defaults to today)
 *
 * Status keys are unchanged from before so existing badges keep working:
 *   midpointStatus     not_applicable | met | on_track | at_risk | overdue   (overdue = missed)
 *   secondHalfStatus   not_applicable | met | pending | on_track | at_risk | overdue
 *   overallStatus      complete | on_track | at_risk | behind | no_requirement
 */
export function computeVolunteerStanding(p) {
  const hoursPerHalf = Number(p.hoursPerHalf) || 0
  const firstWorked = roundToMinute(p.firstHalfWorked)
  const secondWorked = roundToMinute(p.secondHalfWorked)
  const approvedHours = roundToMinute(firstWorked + secondWorked)
  const pendingHours = roundToMinute(p.pendingHours)
  const today = p.today || localDateStr()
  const secondHalfStart = p.secondHalfStart || ''
  const semesterEnd = p.semesterEnd || ''
  const pastMidpoint = !!secondHalfStart && today >= secondHalfStart

  const midpointApplies = !!p.hasRequirement && !!p.coversFirst
  const secondHalfApplies = !!p.hasRequirement && !!p.coversSecond
  const totalRequired = (midpointApplies ? hoursPerHalf : 0) + (secondHalfApplies ? hoursPerHalf : 0)

  // ── No requirement ──────────────────────────────────────────────────────
  if (!p.hasRequirement || totalRequired === 0) {
    return {
      approvedHours, pendingHours,
      firstHalfHours: firstWorked, secondHalfWorked: secondWorked, carriedHours: 0,
      secondHalfHours: 0, secondHalfTarget: 0, secondHalfProgress: 0,
      creditedHours: 0, missedHours: 0,
      totalRequired: 0, remaining: 0, progress: 0, isComplete: true,
      midpointRequired: 0, midpointApplies: false, midpointMet: true, midpointStatus: 'not_applicable',
      secondHalfApplies: false, secondHalfMet: true, secondHalfStatus: 'not_applicable',
      overallStatus: 'no_requirement', hasRequirement: false, pastMidpoint,
    }
  }

  // ── 1st half: only hours worked before the second half starts ───────────
  const midpointRequired = midpointApplies ? hoursPerHalf : 0
  const midpointMet = !midpointApplies || firstWorked >= midpointRequired
  let midpointStatus = 'not_applicable'
  if (midpointApplies) {
    if (midpointMet) midpointStatus = 'met'
    else if (pastMidpoint) midpointStatus = 'overdue'
    else if (secondHalfStart && today >= addDays(secondHalfStart, -FIRST_HALF_AT_RISK_DAYS)) midpointStatus = 'at_risk'
    else midpointStatus = 'on_track'
  }

  // ── 2nd half: hours worked in it, plus 1st-half extras carried forward ──
  // A student who owes only the 2nd half has no 1st-half target to fill, so
  // everything they worked earlier carries forward.
  const carriedHours = secondHalfApplies
    ? roundToMinute(midpointApplies ? Math.max(0, firstWorked - hoursPerHalf) : firstWorked)
    : 0
  const secondHalfTarget = secondHalfApplies ? hoursPerHalf : 0
  const secondHalfHours = secondHalfApplies ? roundToMinute(secondWorked + carriedHours) : 0
  const secondHalfMet = !secondHalfApplies || secondHalfHours >= secondHalfTarget
  const secondHalfProgress = secondHalfTarget > 0
    ? Math.min(100, Math.round((secondHalfHours / secondHalfTarget) * 100))
    : 0
  let secondHalfStatus = 'not_applicable'
  if (secondHalfApplies) {
    if (secondHalfMet) secondHalfStatus = 'met'
    else if (!pastMidpoint) secondHalfStatus = 'pending'
    else if (semesterEnd && today > semesterEnd) secondHalfStatus = 'overdue'
    else if (semesterEnd && today >= addDays(semesterEnd, -SECOND_HALF_AT_RISK_DAYS)) secondHalfStatus = 'at_risk'
    else secondHalfStatus = 'on_track'
  }

  // ── Overall: complete only when every applicable half is met ────────────
  const isComplete = midpointMet && secondHalfMet
  const firstCredit = midpointApplies ? Math.min(hoursPerHalf, firstWorked) : 0
  const secondCredit = secondHalfApplies ? Math.min(hoursPerHalf, secondHalfHours) : 0
  const creditedHours = roundToMinute(firstCredit + secondCredit)
  const firstShort = midpointApplies ? Math.max(0, hoursPerHalf - firstWorked) : 0
  const secondShort = secondHalfApplies ? Math.max(0, hoursPerHalf - secondHalfHours) : 0
  // missed = 1st-half hours that can no longer be made up;
  // remaining = hours the student can still earn toward an open half.
  const missedHours = roundToMinute(pastMidpoint ? firstShort : 0)
  const termOver = !!semesterEnd && today > semesterEnd
  const remaining = roundToMinute(termOver ? 0 : (pastMidpoint ? 0 : firstShort) + secondShort)
  const progress = totalRequired > 0 ? Math.min(100, Math.round((creditedHours / totalRequired) * 100)) : 0

  let overallStatus = 'on_track'
  if (isComplete) overallStatus = 'complete'
  else if (midpointStatus === 'overdue' || secondHalfStatus === 'overdue') overallStatus = 'behind'
  else if (midpointStatus === 'at_risk' || secondHalfStatus === 'at_risk') overallStatus = 'at_risk'

  return {
    approvedHours, pendingHours,
    firstHalfHours: firstWorked, secondHalfWorked: secondWorked, carriedHours,
    secondHalfHours, secondHalfTarget, secondHalfProgress,
    creditedHours, missedHours,
    totalRequired, remaining, progress, isComplete,
    midpointRequired, midpointApplies, midpointMet, midpointStatus,
    secondHalfApplies, secondHalfMet, secondHalfStatus,
    overallStatus, hasRequirement: true, pastMidpoint,
  }
}
