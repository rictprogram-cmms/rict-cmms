// ═══════════════════════════════════════════════════════════════════════════════
// resolveVolunteerWindow — single source of truth for "which volunteer hours
// count toward the current semester".
//
// Used by useVolunteerHours.js (student page + instructor overview/detail),
// DashboardPage.jsx (grade card), and TimeCardsPage.jsx (GB Items report) so
// all three show the same number.
//
// Two windows come back:
//   semesterStart / semesterEnd — the term itself. Drives week numbers and
//                                 first/second-half logic.
//   countStart / countEnd       — the HOURS-COUNTING window. Starts the day
//                                 after the previous term's last day, so hours
//                                 earned over summer roll into Fall and
//                                 winter-break hours roll into Spring, and
//                                 ends on this term's last day — hours reset
//                                 every semester.
//
// THE TERM CALENDAR DECIDES (2026-12-14). Settings → Terms is the source:
//   • the term whose dates contain today is the semester being counted;
//   • between terms, it is the next term to begin (break hours count ahead);
//   • the term's last day is "Term ends", or "Finals end" when that is later;
//   • the count starts the day after the previous term's last day.
// Class statuses no longer matter. (Before, the window was earliest → latest
// ACTIVE class, so once next term's classes were set Active, Fall and Spring
// became one August-to-May window and hours did not reset.)
//
// Only when the term calendar has no usable term does it fall back to the old
// order:
//   1. Explicit settings volunteer_semester_start/_end (if present and not stale)
//   2. Active classes: earliest start_date → latest end_date
//   3. Upcoming classes (start_date > today)
//   4. Current calendar year
//
// asOf: callers that grade a particular class (GB Items report, Dashboard
// grade card) pass a date inside that class's term, so a Fall grade still
// reads Fall's hours when it is looked at after the term has ended.
//
// termId: the Volunteer Hours page's term dropdown passes a term-calendar id
// to look at another semester (e.g. Fall's final standing after the reset).
// The same rules apply to that term: its own dates, its own split, and a
// count that starts the day after the term before it.
//
// Second-half date:
//   secondHalfStart — the first day that counts as the 2nd half. Hours worked
//   before it are 1st-half hours; on/after it, 2nd-half hours (see
//   volunteerStanding.js). It is the term's "Second 8 weeks start"; a term
//   with no split typed in uses the calendar's own default (Monday of week 9).
//   On the no-term fallback it is semester start + volunteer_midpoint_week weeks.
//
// Date strings are YYYY-MM-DD. Use `+ 'T00:00:00'` before new Date() to force
// local parsing (bare dates parse as UTC and shift a day in US timezones).
// ═══════════════════════════════════════════════════════════════════════════════

import { supabase } from '@/lib/supabase'
import { mustData } from '@/lib/supabaseData'
import { defaultHalfSplit } from '@/lib/academicTerms'
import { fallbackSecondHalfStart } from '@/lib/volunteerStanding'

function localDateStr(d) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00')
  d.setDate(d.getDate() + n)
  return localDateStr(d)
}

function windowFromClasses(rows) {
  const starts = rows.map(c => c.start_date).filter(Boolean).sort()
  const ends = rows.map(c => c.end_date).filter(Boolean).sort()
  return {
    start: starts[0] || '',
    end: ends[ends.length - 1] || '',
    semester: rows.find(c => c.semester)?.semester || '',
  }
}

const d10 = v => String(v || '').substring(0, 10)

/** Last day of a term-calendar row: end_date, or finals_end when that is later. */
function termLastDay(t) {
  const e = d10(t?.end_date)
  const fe = d10(t?.finals_end)
  return fe && fe > e ? fe : e
}

/**
 * The term the calendar says is being counted on `dayStr`: the term whose
 * dates contain that day; between terms, the next one to begin. Null when the
 * calendar has neither (no terms, or every term is in the past).
 */
export function termForDay(terms, dayStr) {
  const list = (terms || [])
    .filter(t => d10(t.begin_date) && termLastDay(t))
    .sort((a, b) => d10(a.begin_date).localeCompare(d10(b.begin_date)))
  return list.find(t => d10(t.begin_date) <= dayStr && dayStr <= termLastDay(t))
    || list.find(t => d10(t.begin_date) > dayStr)
    || null
}

/**
 * Fallback only (no calendar term for today): the term-calendar row that best
 * matches a class-derived window. Null if none.
 *
 * The class window alone cannot pick it: once next term's classes are set
 * Active, the window runs from this term's first class to NEXT term's last
 * one, and "most days in common" lands on the wrong term (Dec 2026 picked
 * Spring 2027 and put the 2nd half in March). So, in order:
 *   1. the term whose dates contain today (and touch the class window)
 *   2. the term named like the current semester ("Fall 2026")
 *   3. the term sharing the most days with the class window
 */
function termCovering(terms, semesterStart, semesterEnd, todayStr, currentSemester) {
  const list = (terms || []).filter(t => d10(t.begin_date) && termLastDay(t))
  const touches = t => d10(t.begin_date) <= semesterEnd && termLastDay(t) >= semesterStart

  const now = list.find(t => d10(t.begin_date) <= todayStr && todayStr <= termLastDay(t) && touches(t))
  if (now) return now

  const want = String(currentSemester || '').trim().toLowerCase()
  if (want) {
    const named = list.find(t => String(t.name || '').trim().toLowerCase() === want && touches(t))
    if (named) return named
  }

  let best = null
  let bestDays = 0
  list.forEach(t => {
    const b = d10(t.begin_date)
    const e = termLastDay(t)
    const from = b > semesterStart ? b : semesterStart
    const to = e < semesterEnd ? e : semesterEnd
    if (from > to) return
    const days = Math.round((new Date(to + 'T00:00:00') - new Date(from + 'T00:00:00')) / 86400000) + 1
    if (days > bestDays) { best = t; bestDays = days }
  })
  return best
}

/**
 * @returns {Promise<{
 *   semesterStart: string, semesterEnd: string,
 *   countStart: string, countEnd: string,
 *   currentSemester: string,
 *   priorTermEnd: string|null,   // last end_date before semesterStart (null if none)
 *   includesBreak: boolean,      // countStart < semesterStart
 *   secondHalfStart: string,     // first day of the 2nd half ('' only if nothing could be resolved)
 *   splitSource: 'term'|'weeks', // term calendar, or the legacy week-count fallback
 *   termName: string,            // term-calendar name the split came from ('' on fallback)
 *   termEnd: string,             // that term's last day — the 2nd-half deadline ('' on fallback)
 *   source: 'term'|'settings'|'active'|'upcoming'|'year',
 * }>}
 *
 * @param {Object} [opts]
 * @param {string} [opts.asOf]   YYYY-MM-DD — resolve the term for this day
 *                               instead of today (never later than today).
 * @param {string} [opts.termId] term-calendar id — resolve THIS term (the
 *                               Volunteer Hours term dropdown). Wins over asOf.
 *
 * Also returned: termId (the calendar term used, '' on the class fallback).
 */
export async function resolveVolunteerWindow(opts = {}) {
  const today = new Date()
  const todayStr = localDateStr(today)
  const asOf = d10(opts.asOf)
  const dayStr = asOf && asOf < todayStr ? asOf : todayStr
  let semesterStart = ''
  let semesterEnd = ''
  let currentSemester = ''
  let source = 'year'
  let midpointWeek = 8

  // 0. Term calendar — the source of truth ────────────────────────────────
  let terms = []
  let term = null
  try {
    terms = mustData(await supabase
      .from('academic_terms')
      .select('term_id, name, begin_date, end_date, finals_end, second_half_start'), 'academic_terms.select') || []
    const usable = terms.filter(t => d10(t.begin_date) && termLastDay(t))
    term = (opts.termId && usable.find(t => t.term_id === opts.termId)) || termForDay(terms, dayStr)
    if (term) {
      semesterStart = d10(term.begin_date)
      semesterEnd = termLastDay(term)
      currentSemester = term.name || ''
      source = 'term'
    }
  } catch (err) {
    console.warn('[volunteerWindow] term calendar fetch failed, using classes:', err?.message || err)
  }

  // 1. Explicit settings (legacy fallback; also supplies the week count) ───
  try {
    const rows = mustData(await supabase
      .from('settings')
      .select('setting_key, setting_value')
      .in('setting_key', ['volunteer_semester_start', 'volunteer_semester_end', 'volunteer_current_semester', 'volunteer_midpoint_week']), 'settings.select')
    const map = {}
    ;(rows || []).forEach(r => { map[r.setting_key] = r.setting_value })
    midpointWeek = parseInt(map.volunteer_midpoint_week) || 8
    const s = map.volunteer_semester_start || ''
    const e = map.volunteer_semester_end || ''
    const stale = e && new Date(e + 'T23:59:59') < today
    if (!term && s && e && !stale) {
      semesterStart = s
      semesterEnd = e
      currentSemester = map.volunteer_current_semester || ''
      source = 'settings'
    }
  } catch (err) {
    console.warn('[volunteerWindow] settings fetch failed:', err?.message || err)
  }

  // 2. Active classes ──────────────────────────────────────────────────────
  if (!semesterStart || !semesterEnd) {
    try {
      const rows = mustData(await supabase
        .from('classes')
        .select('start_date, end_date, semester')
        .eq('status', 'Active')
        .order('start_date', { ascending: true })
        .limit(20), 'classes.select')
      if (rows && rows.length > 0) {
        const w = windowFromClasses(rows)
        if (w.start && w.end) {
          semesterStart = w.start; semesterEnd = w.end
          currentSemester = currentSemester || w.semester
          source = 'active'
        }
      }
    } catch (err) {
      console.warn('[volunteerWindow] active classes fetch failed:', err?.message || err)
    }
  }

  // 3. Upcoming classes (between semesters) ───────────────────────────────
  //    Take the earliest future start, then every class starting within 45
  //    days of it (one term), so a Fall + Spring pair isn't merged.
  if (!semesterStart || !semesterEnd) {
    try {
      const rows = mustData(await supabase
        .from('classes')
        .select('start_date, end_date, semester')
        .gt('start_date', todayStr)
        .order('start_date', { ascending: true })
        .limit(20), 'classes.select')
      if (rows && rows.length > 0) {
        const first = rows[0].start_date
        const cutoff = addDays(first, 45)
        const term = rows.filter(c => c.start_date && c.start_date <= cutoff)
        const w = windowFromClasses(term)
        if (w.start && w.end) {
          semesterStart = w.start; semesterEnd = w.end
          currentSemester = currentSemester || w.semester
          source = 'upcoming'
        }
      }
    } catch (err) {
      console.warn('[volunteerWindow] upcoming classes fetch failed:', err?.message || err)
    }
  }

  // 4. Calendar-year fallback ──────────────────────────────────────────────
  if (!semesterStart) semesterStart = `${today.getFullYear()}-01-01`
  if (!semesterEnd) semesterEnd = `${today.getFullYear()}-12-31`

  // 5. Prior term end → counting window start ─────────────────────────────
  //    The previous term's last day on the calendar. When the calendar has no
  //    earlier term: any class record (any status) that ended before this
  //    semester began.
  let priorTermEnd = null
  if (term) {
    const earlier = terms.map(termLastDay).filter(e => e && e < semesterStart).sort()
    if (earlier.length) priorTermEnd = earlier[earlier.length - 1]
  }
  if (!priorTermEnd) try {
    const rows = mustData(await supabase
      .from('classes')
      .select('end_date')
      .lt('end_date', semesterStart)
      .order('end_date', { ascending: false })
      .limit(1), 'classes.select')
    if (rows && rows.length > 0 && rows[0].end_date) priorTermEnd = rows[0].end_date
  } catch (err) {
    console.warn('[volunteerWindow] prior term fetch failed:', err?.message || err)
  }

  const countStart = priorTermEnd ? addDays(priorTermEnd, 1) : semesterStart
  const countEnd = semesterEnd

  // 6. Second-half start → the term's own split, week count as a fallback ─
  let secondHalfStart = ''
  let splitSource = 'weeks'
  let termName = ''
  let termEnd = ''
  const splitTerm = term || termCovering(terms, semesterStart, semesterEnd, todayStr, currentSemester)
  if (splitTerm) {
    const split = d10(splitTerm.second_half_start) || defaultHalfSplit(d10(splitTerm.begin_date)).second_half_start
    if (split) { secondHalfStart = split; splitSource = 'term'; termName = splitTerm.name || ''; termEnd = termLastDay(splitTerm) }
  }
  if (!secondHalfStart) secondHalfStart = fallbackSecondHalfStart(semesterStart, midpointWeek)

  return {
    semesterStart, semesterEnd,
    countStart, countEnd,
    currentSemester,
    priorTermEnd,
    includesBreak: countStart < semesterStart,
    secondHalfStart,
    splitSource,
    termName,
    termEnd,
    termId: term?.term_id || '',
    source,
  }
}

/** "Jun 15, 2026" from YYYY-MM-DD, local-safe. */
export function formatWindowDate(dateStr) {
  if (!dateStr) return ''
  return new Date(dateStr + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
}
