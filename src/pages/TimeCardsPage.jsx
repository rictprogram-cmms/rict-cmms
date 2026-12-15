/**
 * RICT CMMS - Time Cards Page (React/Supabase)
 *
 * Features:
 * - Individual Time Card tab (student sees own, instructor picks any)
 * - Class Weekly Report tab (instructor only)
 * - GB Items tab (instructor only) — end-of-class gradebook export:
 *     Attendance %, On Track % (weeks elapsed so far), WOC Ratio, Volunteer
 *     Hours per student over the class start_date → end_date window
 *     (finals week excluded)
 * - Week navigation + date range picker
 * - Class summary cards (hours vs required)
 * - Attendance analysis:
 *     · Late arrival detection (with grace period from settings)
 *     · Early departure detection (with grace period)
 *     · Walk-in detection (no lab signup for that date)
 *     · No-show indicator
 *     · Attendance score & accountability summary
 * - Add/Edit/Delete entries (instructor only — direct)
 * - Request Entry (student/work study — pending approval)
 * - Report: date-range report per class with WEEK-BY-WEEK breakdown
 *     · Shows each week's hours, attendance flags, and lab completion status
 *     · Individual student report OR batch class report (all students)
 * - Print-friendly layout with page breaks per student in batch mode
 * - All Done (students / work study): instructor-swipe card at the top of the
 *   Individual Time Card tab (AllDoneSection) — moved here from the retired
 *   Weekly Labs Tracker page. Students confirm hours, get swiped, then punch out.
 *   Instructors undo an All Done by deleting its time_clock marker row from the
 *   entry list; ConfirmDeleteModal explains that when the row is an All Done.
 * - Mark All Done by hand (Reports / edit_time): "Mark week All Done" on the
 *   Individual Time Card and "Mark All Done" on each Behind row of the Class
 *   Weekly Report. Both open MarkAllDoneModal, which writes the same All Done
 *   marker the badge swipe writes (useTimeEntryActions.markWeekAllDone), so
 *   every report already treats it the same and the undo above still applies.
 *   Only offered when the selected range is a single Mon–Sun week that has
 *   started. Every dialog needs an "I confirm…" tick before it will save.
 *   Class Weekly Report rows have checkboxes + "Mark selected All Done"
 *   (BulkMarkAllDoneModal), one save per student. Saves go through the server
 *   function mark_all_done_manual when installed (permission checked on the
 *   server, one transaction), else the browser path.
 * - All Done badges carry a tooltip / screen-reader text saying who swiped or
 *   marked it (allDoneSourceText).
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react'
import { Field } from '@/components/ui'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
import { useDialogA11y } from '@/hooks/useDialogA11y'
import { supabase } from '@/lib/supabase'
import { SUPER_ADMIN_EMAIL } from '@/lib/superAdmin'
import { mustData } from '@/lib/supabaseData'
import { resolveVolunteerWindow } from '@/lib/volunteerWindow'
import {
  useUsersForReports, useClassesList, useTimeCardData,
  useClassWeeklyReport, useTimeEntryActions, getWeekRange, toDateStr,
  generateUserReport
} from '@/hooks/useTimeCards'
import { useWOCRatio } from '@/hooks/useWOCRatio'
import { buildClassWeeks } from '@/hooks/useWeeklyLabs'
import {
  ChevronLeft, ChevronRight, Printer, Plus, Edit3, Trash2,
  Loader2, Clock, User, Users, AlertTriangle, CheckCircle2,
  X, Timer, Send, Shield, LogIn, LogOut, Footprints,
  FileText, Calendar, ArrowLeft, BookOpen, BadgeCheck,
  ChevronDown, ChevronUp, FilePenLine, MessageCircle,
  Download, GraduationCap, ClipboardCheck
} from 'lucide-react'
import { useNavigate } from 'react-router-dom'
import PendingTimeRequestsPanel from '@/components/PendingTimeRequestsPanel'
import AllDoneSection from '@/components/AllDoneSection'

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

// NOTE: Timestamps in the DB use "local-as-UTC" convention from the GAS migration.
// e.g. a 7:56 AM CST punch is stored as "07:56:00+00". We must read UTC components
// to display the correct local time. This will be normalized at spring break cutover.
function formatDate(val) {
  if (!val) return '—'
  try {
    const d = new Date(val)
    // Read UTC components (which actually represent local time)
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
      .toLocaleDateString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric',
        timeZone: 'UTC'
      })
  } catch { return '—' }
}

function formatTime(val) {
  if (!val) return '—'
  try {
    const d = new Date(val)
    // Read UTC components (which actually represent local time)
    const h = d.getUTCHours()
    const m = d.getUTCMinutes()
    const ampm = h >= 12 ? 'PM' : 'AM'
    const h12 = h % 12 || 12
    return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`
  } catch { return '—' }
}

/**
 * Small "+N make-up" badge shown next to a required-hours figure when an
 * approved absence / late-submission request added hours to that week
 * (see useMakeupHours.js).
 */
function MakeupBadge({ hours, className = '' }) {
  const n = Number(hours) || 0
  if (n <= 0) return null
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 text-[10px] font-semibold ${className}`}
      title={`Includes ${formatHours(n)} make-up hour${n === 1 ? '' : 's'} from an approved request the previous week`}
    >
      +{formatHours(n)} make-up
    </span>
  )
}

/**
 * Closure-adjusted badge — shown when a Closed lab day (or a first/last
 * partial class week) reduced this week's requirement, e.g. "4/5 days".
 * Visible text (not tooltip-only) so screen readers announce it.
 */
function ClosureBadge({ closure, nominalHours, finals = false, finalsHours, finalsSplit = false, examHours, className = '' }) {
  if (finals) {
    const fh = Number(finalsHours) || 0
    const detail = finalsSplit
      ? `Finals start mid-week — ${closure?.open ?? 0} of ${closure?.scheduled ?? 0} regular lab days prorated, plus ${formatHours(Number(examHours) || 0)} for the exam: ${formatHours(fh)} total${Number(nominalHours) > 0 ? ` (normally ${formatHours(nominalHours)})` : ''}`
      : `Finals week — ${formatHours(fh)} required for the exam${Number(nominalHours) > 0 ? ` (normally ${formatHours(nominalHours)})` : ''}`
    return (
      <span
        className={`inline-flex items-center px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-semibold ${className}`}
        title={detail}
      >
        Finals
        <span className="sr-only">. {detail}</span>
      </span>
    )
  }
  if (!closure?.adjusted) return null
  const pct = Math.round((closure.factor || 1) * 100)
  const why = closure.closed > 0 && closure.outOfRange > 0
    ? `${closure.closed} closed day${closure.closed === 1 ? '' : 's'} and ${closure.outOfRange} day${closure.outOfRange === 1 ? '' : 's'} outside the class dates`
    : closure.closed > 0
      ? `${closure.closed} closed day${closure.closed === 1 ? '' : 's'}`
      : `${closure.outOfRange} day${closure.outOfRange === 1 ? '' : 's'} outside the class dates`
  const nominal = Number(nominalHours) || 0
  const detail = `Adjusted to ${pct}% — ${closure.open} of ${closure.scheduled} lab days (${why})${nominal > 0 ? `, from ${formatHours(nominal)}` : ''}`
  return (
    <span
      className={`inline-flex items-center px-1.5 py-0.5 rounded bg-sky-100 text-sky-800 text-[10px] font-semibold ${className}`}
      title={detail}
    >
      {closure.open}/{closure.scheduled} days
      <span className="sr-only">. {detail}</span>
    </span>
  )
}

function formatHours(h) {
  const totalMins = Math.round((Number(h) || 0) * 60)
  if (totalMins <= 0) return '0h'
  const hrs = Math.floor(totalMins / 60)
  const mins = totalMins % 60
  if (hrs === 0) return `${mins}m`
  if (mins === 0) return `${hrs}h`
  return `${hrs}h ${mins}m`
}

// ── Live hours for open punches ──────────────────────────────────────────────
// time_clock.total_hours is only written at punch-out, so an open entry
// contributes 0h to the tiles/total until then. These helpers compute the
// elapsed time client-side (display only — nothing is written to the DB).
// punch_in uses the fake-UTC convention, so "now" is converted to the same
// convention before subtracting (same math as punchOutEntry in useTimeCards).

/** Fake-UTC date string (YYYY-MM-DD) of a stored punch timestamp */
function punchDateStr(ts) {
  if (!ts) return null
  const d = new Date(ts)
  if (isNaN(d)) return null
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/** Current local wall-clock time expressed in fake-UTC milliseconds */
function nowFakeUtcMs(now = new Date()) {
  return Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(),
    now.getHours(), now.getMinutes(), now.getSeconds())
}

/** Hours elapsed since punch_in (rounded to the minute, never negative) */
function liveElapsedHours(punchIn, fakeUtcNow) {
  const pi = new Date(punchIn).getTime()
  if (isNaN(pi)) return 0
  const hrs = (fakeUtcNow - pi) / 3600000
  return hrs > 0 ? Math.round(hrs * 60) / 60 : 0
}

/**
 * An entry counts as "live" only if it is still punched in AND the punch-in
 * happened today. A forgotten punch-out from a prior day would otherwise
 * accrue 20+ hours and flip a tile to Complete; those stay at 0h until an
 * instructor punches them out.
 */
function isLiveEntry(e, todayStr) {
  return e?.status === 'Punched In' && !e.punch_out && punchDateStr(e.punch_in) === todayStr
}

/** Small "live" indicator shown next to figures that include in-progress time */
function LivePill({ className = '' }) {
  return (
    <span className={`inline-flex items-center gap-1 text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-green-100 text-green-700 align-middle ${className}`}
      title="Includes time still in progress — updates every minute until punch-out">
      <span className="w-1.5 h-1.5 rounded-full bg-green-500" aria-hidden="true" />
      Live
      <span className="sr-only"> — includes time still in progress, updates every minute</span>
    </span>
  )
}

function formatDateRange(start, end) {
  // Date-only strings parse as UTC midnight in new Date(); append T00:00:00
  // so the header shows the selected local dates (was one day early).
  const s = new Date(start + 'T00:00:00')
  const e = new Date(end + 'T00:00:00')
  const opts = { month: 'short', day: 'numeric' }
  return `${s.toLocaleDateString('en-US', opts)} – ${e.toLocaleDateString('en-US', { ...opts, year: 'numeric' })}`
}

function formatDateLong(dateStr) {
  if (!dateStr) return ''
  const d = new Date(dateStr + 'T00:00:00')
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
}

function formatDateShort(dateStr) {
  if (!dateStr) return ''
  const s = String(dateStr)
  const d = new Date(s.length === 10 ? s + 'T00:00:00' : s)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function minutesToTimeStr(min) {
  if (min === null || min === undefined) return '—'
  const h = Math.floor(min / 60)
  const m = min % 60
  const ampm = h >= 12 ? 'PM' : 'AM'
  const h12 = h % 12 || 12
  return `${h12}:${String(m).padStart(2, '0')} ${ampm}`
}

function formatMinutes(min) {
  if (!min) return ''
  if (min >= 60) return `${Math.floor(min / 60)}h ${min % 60}m`
  return `${min}m`
}


// ═══════════════════════════════════════════════════════════════════════════════
// MAIN PAGE
// ═══════════════════════════════════════════════════════════════════════════════

export default function TimeCardsPage() {
  const { profile } = useAuth()
  const { hasPerm } = usePermissions('Reports')
  // Use DB permission instead of hardcoded role check
  const isInstructor = hasPerm('view_all')
  const canEditTime = hasPerm('edit_time')
  const { users } = useUsersForReports({ canViewAll: isInstructor })
  // includeInactive: true so historical reports can reference old/inactive classes
  const { classes } = useClassesList({ includeInactive: true })
  // For add/request modals, only show currently active classes
  const activeClasses = useMemo(() => (classes || []).filter(c => c.status === 'Active'), [classes])
  const timeCard = useTimeCardData()
  const classReport = useClassWeeklyReport()
  const actions = useTimeEntryActions({ canEdit: canEditTime })

  const [tab, setTab] = useState('timecard')
  const [startDate, setStartDate] = useState(() => toDateStr(getWeekRange().start))
  const [endDate, setEndDate] = useState(() => toDateStr(getWeekRange().end))
  const [selectedUserId, setSelectedUserId] = useState('')
  const [selectedClass, setSelectedClass] = useState('')

  // Modals
  const [showAddModal, setShowAddModal] = useState(false)
  const [showRequestModal, setShowRequestModal] = useState(false)
  const [showEditModal, setShowEditModal] = useState(false)
  const [editingEntry, setEditingEntry] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(null)
  const [showEditRequestModal, setShowEditRequestModal] = useState(false)
  const [editRequestEntry, setEditRequestEntry] = useState(null)
  // Manual All Done: { userId, name, fallbackClass, source: 'timecard' | 'classweekly' }
  const [allDoneTarget, setAllDoneTarget] = useState(null)
  // Bulk manual All Done (Class Weekly Report): { students: [...], fallbackClass }
  const [allDoneBulk, setAllDoneBulk] = useState(null)

  // Report
  const [showReportModal, setShowReportModal] = useState(false)
  const [reportData, setReportData] = useState(null)
  // Toggle to show/hide inactive (historical) classes in dropdowns
  const [showInactiveClasses, setShowInactiveClasses] = useState(false)

  // ── GB Items (instructor end-of-class gradebook export) ─────────────────────
  // State for the GB Items tab. Date window comes from class.start_date →
  // (finals_start − 1 day) when finals exist, otherwise class.end_date.
  const [gbSelectedClass, setGbSelectedClass] = useState('')
  const [gbReportData, setGbReportData] = useState(null)
  const [gbReportLoading, setGbReportLoading] = useState(false)
  const [gbReportError, setGbReportError] = useState('')
  const [gbProgress, setGbProgress] = useState({ current: 0, total: 0 })
  const [gbShowInactive, setGbShowInactive] = useState(false)

  const gbClassConfig = useMemo(() => {
    if (!gbSelectedClass) return null
    return (classes || []).find(
      c => c.course_id === gbSelectedClass || c.class_id === gbSelectedClass
    ) || null
  }, [gbSelectedClass, classes])

  const gbDateRange = useMemo(() => {
    if (!gbClassConfig) return { start: null, end: null }
    const start = gbClassConfig.start_date || null
    let end = gbClassConfig.end_date || null
    // Exclude finals week: end = day before finals_start (when configured)
    if (gbClassConfig.finals_start) {
      const fs = new Date(gbClassConfig.finals_start + 'T00:00:00')
      fs.setDate(fs.getDate() - 1)
      const y = fs.getFullYear()
      const m = String(fs.getMonth() + 1).padStart(2, '0')
      const d = String(fs.getDate()).padStart(2, '0')
      end = `${y}-${m}-${d}`
    }
    return { start, end }
  }, [gbClassConfig])

  // WOC scores keyed to the class window. Only fetches all-user scores when
  // the GB tab is active AND a class is selected (canViewAll gates the
  // ranked-users computation in useWOCRatio). Dates are passed regardless so
  // the activity factor reflects the class window for the current user too.
  const wocCanViewAll = isInstructor && tab === 'gbitems' && !!gbSelectedClass
  const wocReport = useWOCRatio({
    canViewAll: wocCanViewAll,
    startDate: tab === 'gbitems' ? gbDateRange.start : null,
    endDate: tab === 'gbitems' ? gbDateRange.end : null,
  })

  useEffect(() => {
    if (profile && !isInstructor && profile.user_id) setSelectedUserId(profile.user_id)
  }, [profile, isInstructor])

  useEffect(() => {
    if (selectedUserId && startDate && endDate && tab === 'timecard')
      timeCard.fetchTimeCard(selectedUserId, startDate, endDate)
  }, [selectedUserId, startDate, endDate, tab])

  useEffect(() => {
    if (selectedClass && startDate && endDate && tab === 'classweekly')
      classReport.fetchReport(selectedClass, startDate, endDate)
  }, [selectedClass, startDate, endDate, tab])

  // Auto-load GB Items when the user picks a class on the GB tab.
  // Heavy load runs ONLY when the class window changes — not when WOC scores
  // arrive. WOC scores are patched in by the separate effect below to avoid
  // re-running the per-student attendance loop and flashing the loading
  // spinner a second time.
  useEffect(() => {
    if (tab !== 'gbitems') return
    if (!gbSelectedClass || !gbClassConfig) {
      setGbReportData(null)
      setGbReportError('')
      return
    }
    if (!gbDateRange.start || !gbDateRange.end) {
      setGbReportError('This class is missing a start date or end date — set them in Class Settings to generate the report.')
      setGbReportData(null)
      return
    }
    loadGBReport()
    // loadGBReport is defined below; its stable identity isn't needed because
    // we only call it from this effect and the WOC patcher.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gbSelectedClass, gbClassConfig, gbDateRange.start, gbDateRange.end, tab])

  // Light patch: when WOC scores finish loading (or refresh), splice them into
  // the existing GB rows in place. No network calls, no spinner, no full
  // reload. The `changed` guard prevents an infinite loop — once scores are
  // patched in, the next run sees no diff and exits without setState.
  useEffect(() => {
    if (!gbReportData || !wocReport.allScores) return
    const wocByEmail = new Map(
      wocReport.allScores.map(s => [(s.email || '').toLowerCase().trim(), s])
    )
    let changed = false
    const updated = gbReportData.students.map(s => {
      const woc = wocByEmail.get((s.email || '').toLowerCase().trim())
      const newScore = woc ? woc.score : null
      if (newScore !== s.wocScore) {
        changed = true
        return { ...s, wocScore: newScore }
      }
      return s
    })
    if (changed) {
      setGbReportData({ ...gbReportData, students: updated })
    }
  }, [wocReport.allScores, gbReportData])

  const loadGBReport = async () => {
    if (!gbClassConfig) return
    const startDate = gbDateRange.start
    const endDate = gbDateRange.end
    if (!startDate || !endDate) return

    setGbReportLoading(true)
    setGbReportError('')
    setGbProgress({ current: 0, total: 0 })

    try {
      const courseId = gbClassConfig.course_id
      const classId = gbClassConfig.class_id

      // 1. Profiles + enrolled students (matches ReportModal pattern: profile
      //    enrollment for active classes, plus time_clock enrollment for
      //    inactive classes where students may have been moved to new classes).
      const { data: profilesData, error: profilesErr } = await supabase
        .from('profiles')
        .select('user_id, first_name, last_name, email, classes, role, id, time_clock_only')
        .eq('status', 'Active')
        .neq('email', SUPER_ADMIN_EMAIL) // utility admin never appears in people lists
      if (profilesErr) throw profilesErr

      const enrolledByProfile = new Set(
        (profilesData || [])
          .filter(p => {
            if (p.role === 'Instructor') return false
            if (p.time_clock_only === 'Yes') return false
            const cls = (p.classes || '').split(',').map(c => c.trim())
            return cls.includes(courseId) || cls.includes(classId)
          })
          .map(p => p.user_id)
      )

      let enrolledByTimeClock = new Set()
      if (gbClassConfig.status !== 'Active') {
        const tcCheck = mustData(await supabase
          .from('time_clock')
          .select('user_id')
          .or(`course_id.eq.${courseId},class_id.eq.${classId}`)
          .gte('punch_in', startDate)
          .lte('punch_in', endDate + 'T23:59:59'), 'time_clock.select')
        ;(tcCheck || []).forEach(r => { if (r.user_id) enrolledByTimeClock.add(r.user_id) })
      }

      const allEnrolledIds = new Set([...enrolledByProfile, ...enrolledByTimeClock])
      const enrolledStudents = (profilesData || [])
        .filter(p => allEnrolledIds.has(p.user_id))
        .sort((a, b) => {
          const nameA = `${a.last_name} ${a.first_name}`.toLowerCase()
          const nameB = `${b.last_name} ${b.first_name}`.toLowerCase()
          return nameA.localeCompare(nameB)
        })

      if (enrolledStudents.length === 0) {
        setGbReportData({
          classConfig: gbClassConfig,
          dateRange: { start: startDate, end: endDate },
          students: [],
          generatedAt: new Date().toISOString(),
        })
        return
      }

      setGbProgress({ current: 0, total: enrolledStudents.length })

      // 2. Grace period
      let gracePeriod = 10
      try {
        const gs = mustData(await supabase
          .from('settings')
          .select('setting_value')
          .eq('setting_key', 'grace_period_minutes')
          .maybeSingle(), 'settings.select')
        if (gs?.setting_value) gracePeriod = parseInt(gs.setting_value) || 10
      } catch {}

      // 3. All classes (needed by generateUserReport for cross-class context)
      const classesData = mustData(await supabase.from('classes').select('*'), 'classes.select')

      // 4. Volunteer hours per student. IMPORTANT: volunteer hours are graded
      //    PROGRAM-WIDE (semester window), not class-window. The window comes
      //    from the shared resolver (src/lib/volunteerWindow.js) and uses the
      //    HOURS-COUNTING range, which starts the day after the previous term
      //    ended — so summer/winter-break hours count toward the next term.
      //    Filter by approval_status='Approved' so unapproved entries don't
      //    count (matches the page).
      let volSemStart = null
      let volSemEnd = null
      try {
        // asOf: the middle of this report's date range (never later than
        // today), so the hours come from the term the report is FOR. The
        // window now follows the term calendar and resets when a term ends —
        // without this, a Fall report run after the term ended would read
        // Spring's hours.
        let asOf
        try {
          const a = new Date(startDate + 'T00:00:00').getTime()
          const b = new Date(endDate + 'T00:00:00').getTime()
          if (!Number.isNaN(a) && !Number.isNaN(b)) {
            const mid = new Date(a + (b - a) / 2)
            asOf = `${mid.getFullYear()}-${String(mid.getMonth() + 1).padStart(2, '0')}-${String(mid.getDate()).padStart(2, '0')}`
          }
        } catch { /* fall back to today */ }
        const win = await resolveVolunteerWindow({ asOf })
        volSemStart = win.countStart
        volSemEnd = win.countEnd
      } catch (semErr) {
        console.warn('GB report: volunteer semester window fetch failed, using class window as fallback:', semErr)
        volSemStart = startDate
        volSemEnd = endDate
      }

      const emails = enrolledStudents.map(s => s.email).filter(Boolean)
      const volunteerByEmail = {}
      if (emails.length > 0) {
        try {
          const volData = mustData(await supabase
            .from('time_clock')
            .select('user_email, total_hours, approval_status, punch_in')
            .in('user_email', emails)
            .eq('entry_type', 'Volunteer')
            .eq('approval_status', 'Approved')
            .gte('punch_in', volSemStart + 'T00:00:00')
            .lte('punch_in', volSemEnd + 'T23:59:59'), 'time_clock.select')
          ;(volData || []).forEach(r => {
            const e = (r.user_email || '').toLowerCase().trim()
            if (!e) return
            volunteerByEmail[e] = (volunteerByEmail[e] || 0) + (parseFloat(r.total_hours) || 0)
          })
        } catch (volErr) {
          console.warn('GB report: volunteer hours fetch failed:', volErr)
        }
      }

      // 5. WOC scores — already loaded by useWOCRatio above. Build email→score map.
      const wocByEmail = new Map(
        (wocReport.allScores || []).map(s => [(s.email || '').toLowerCase().trim(), s])
      )

      // 6. Per-student attendance via generateUserReport (reuses the same
      //    cross-class All Done propagation logic the rest of the report uses).
      //    "On Track %" is derived from the same per-week scores, counting only
      //    the weeks that have elapsed as of today (see computeGBOnTrack).
      const asOfDate = toDateStr(new Date())
      const studentRows = []
      for (let i = 0; i < enrolledStudents.length; i++) {
        const s = enrolledStudents[i]
        setGbProgress({ current: i + 1, total: enrolledStudents.length })
        try {
          const r = await generateUserReport(s, startDate, endDate, gracePeriod, classesData)
          const cr = (r.classReports || []).find(x => x.courseId === courseId)
          const attendanceScore = cr ? cr.attendance.attendanceScore : null
          const onTrack = computeGBOnTrack(cr ? cr.weeklyBreakdown : [], asOfDate)
          const totalHours = cr ? cr.totalHours : 0
          const requiredTotal = cr ? cr.totalRequiredHours : 0
          const woc = wocByEmail.get((s.email || '').toLowerCase().trim())
          studentRows.push({
            userId: s.user_id,
            name: `${s.first_name} ${s.last_name}`.trim(),
            email: s.email || '',
            role: s.role || '',
            attendanceScore,
            onTrackScore: cr ? onTrack.score : null,
            onTrackWeeks: onTrack.weeksCounted,
            onTrackTotalWeeks: onTrack.totalWeeks,
            totalHours: Math.round(totalHours * 100) / 100,
            requiredTotal: Math.round(requiredTotal * 100) / 100,
            wocScore: woc ? woc.score : null,
            volunteerHours: Math.round(((volunteerByEmail[(s.email || '').toLowerCase().trim()] || 0)) * 100) / 100,
          })
        } catch (rowErr) {
          console.warn(`GB report: failed for ${s.first_name} ${s.last_name}:`, rowErr)
          studentRows.push({
            userId: s.user_id,
            name: `${s.first_name} ${s.last_name}`.trim(),
            email: s.email || '',
            role: s.role || '',
            attendanceScore: null,
            onTrackScore: null,
            onTrackWeeks: 0,
            onTrackTotalWeeks: 0,
            totalHours: 0,
            requiredTotal: 0,
            wocScore: null,
            volunteerHours: 0,
            error: rowErr.message,
          })
        }
      }

      setGbReportData({
        classConfig: gbClassConfig,
        dateRange: { start: startDate, end: endDate },
        volunteerWindow: { start: volSemStart, end: volSemEnd },
        asOfDate,
        students: studentRows,
        generatedAt: new Date().toISOString(),
      })
    } catch (err) {
      console.error('GB report error:', err)
      setGbReportError('Failed to load GB Items: ' + (err.message || 'Unknown error'))
      setGbReportData(null)
    } finally {
      setGbReportLoading(false)
      setGbProgress({ current: 0, total: 0 })
    }
  }

  const nav = (offset) => {
    const d = new Date(startDate + 'T00:00:00')
    d.setDate(d.getDate() + offset)
    const range = getWeekRange(d)
    setStartDate(toDateStr(range.start))
    setEndDate(toDateStr(range.end))
  }
  const goThisWeek = () => {
    const range = getWeekRange()
    setStartDate(toDateStr(range.start))
    setEndDate(toDateStr(range.end))
  }

  const selectedUserName = useMemo(() => {
    if (!selectedUserId) return ''
    if (!isInstructor && profile) return `${profile.first_name} ${profile.last_name}`
    const u = users.find(u => u.user_id === selectedUserId)
    return u ? `${u.first_name} ${u.last_name}` : selectedUserId
  }, [selectedUserId, users, profile, isInstructor])

  const handleDelete = async (recordId) => {
    const res = await actions.deleteEntry(recordId)
    if (res?.success) { setConfirmDelete(null); timeCard.fetchTimeCard(selectedUserId, startDate, endDate) }
  }
  const handleEntrySaved = () => {
    setShowAddModal(false); setShowEditModal(false); setEditingEntry(null)
    timeCard.fetchTimeCard(selectedUserId, startDate, endDate)
  }
  const handleRequestSubmitted = () => setShowRequestModal(false)
  const handleEditRequestSubmitted = () => {
    setShowEditRequestModal(false)
    setEditRequestEntry(null)
    timeCard.fetchTimeCard(selectedUserId, startDate, endDate)
  }

  const canAddEntry = hasPerm('edit_time') && tab === 'timecard' && selectedUserId
  const canRequestEntry = !hasPerm('edit_time') && tab === 'timecard' && selectedUserId

  // ── Manual All Done ──
  // Offered only when the selected range sits inside ONE Mon–Sun week that has
  // already started (an All Done can't be dated in the future).
  const allDoneWeek = useMemo(() => {
    if (!startDate || !endDate || endDate < startDate) return { single: false, reason: 'Pick a single week (Mon–Sun) to mark All Done.' }
    const range = getWeekRange(new Date(startDate + 'T00:00:00'))
    const weekStart = toDateStr(range.start)
    const weekEnd = toDateStr(range.end)
    if (endDate > weekEnd) return { single: false, reason: 'Pick a single week (Mon–Sun) to mark All Done.' }
    const today = toDateStr(new Date())
    if (weekStart > today) return { single: false, reason: 'This week hasn’t started yet.' }
    return { single: true, weekStart, weekEnd, reason: '' }
  }, [startDate, endDate])
  const canMarkAllDone = canEditTime && isInstructor
  const classWeeklyFallbackClass = classReport.classInfo
    ? { classId: classReport.classInfo.class_id || '', courseName: classReport.classInfo.course_id || selectedClass }
    : { classId: '', courseName: selectedClass }
  const handleAllDoneBulkDone = () => {
    setAllDoneBulk(null)
    if (selectedClass) classReport.fetchReport(selectedClass, startDate, endDate)
  }
  const handleAllDoneSaved = () => {
    const source = allDoneTarget?.source
    setAllDoneTarget(null)
    if (source === 'classweekly') {
      if (selectedClass) classReport.fetchReport(selectedClass, startDate, endDate)
    } else if (selectedUserId) {
      timeCard.fetchTimeCard(selectedUserId, startDate, endDate)
    }
  }

  // If report is active, show the report view
  if (reportData) {
    return <ReportView reportData={reportData} onClose={() => setReportData(null)} />
  }

  return (
    <div className="p-4 lg:p-6 max-w-7xl mx-auto space-y-5 print:p-0 print:space-y-3">

      {/* Tabs */}
      {isInstructor && (
        <div className="flex gap-2 print:hidden flex-wrap">
          <TabBtn active={tab === 'timecard'} icon={<User size={16} aria-hidden="true" />}
            label="Individual Time Card" onClick={() => setTab('timecard')} />
          <TabBtn active={tab === 'classweekly'} icon={<Users size={16} aria-hidden="true" />}
            label="Class Weekly Report" onClick={() => setTab('classweekly')} />
          <TabBtn active={tab === 'gbitems'} icon={<GraduationCap size={16} aria-hidden="true" />}
            label="GB Items" onClick={() => setTab('gbitems')} />
          <TabBtn active={tab === 'pending'} icon={<Clock size={16} aria-hidden="true" />}
            label="Pending Requests" onClick={() => setTab('pending')} />
        </div>
      )}

      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden">
        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => nav(-7)} title="Previous Week" aria-label="Previous week"
              className="flex items-center justify-center rounded-lg border border-surface-200 bg-white hover:bg-surface-50 text-surface-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center">
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <button onClick={goThisWeek}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-surface-200 bg-white hover:bg-surface-50 text-surface-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
              This Week
            </button>
            <button type="button" onClick={() => nav(7)} title="Next Week" aria-label="Next week"
              className="flex items-center justify-center rounded-lg border border-surface-200 bg-white hover:bg-surface-50 text-surface-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center">
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
          <div className="flex items-center gap-2 text-sm text-surface-600">
            <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} aria-label="Start date"
              className="px-2 py-1.5 min-h-[44px] border border-surface-200 rounded-lg text-xs bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
            <span className="text-surface-400" aria-hidden="true">to</span>
            <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)} aria-label="End date"
              className="px-2 py-1.5 min-h-[44px] border border-surface-200 rounded-lg text-xs bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
          </div>
        </div>
        <div className="flex items-center gap-2">
          {canAddEntry && (
            <button onClick={() => setShowAddModal(true)}
              className="flex items-center gap-1.5 px-3 py-2 bg-brand-600 hover:bg-brand-700 text-white text-xs font-medium rounded-lg min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
              <Plus size={14} aria-hidden="true" /> Add Entry
            </button>
          )}
          {canRequestEntry && (
            <button onClick={() => setShowRequestModal(true)}
              className="flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-700 text-white text-xs font-medium rounded-lg min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
              <Send size={14} aria-hidden="true" /> Request Entry
            </button>
          )}
          <button onClick={() => setShowReportModal(true)}
            className="flex items-center gap-1.5 px-3 py-2 bg-teal-600 hover:bg-teal-700 text-white text-xs font-medium rounded-lg min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            <FileText size={14} aria-hidden="true" /> Report
          </button>
          <button onClick={() => window.print()}
            className="flex items-center gap-1.5 px-3 py-2 border border-surface-200 bg-white text-surface-600 text-xs font-medium rounded-lg hover:bg-surface-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            <Printer size={14} aria-hidden="true" /> Print
          </button>
        </div>
      </div>

      {/* ─── Individual Time Card ──────────────────────────────────────── */}
      {tab === 'timecard' && (
        <>
          {/* All Done — own card only (instructors don't get swiped) */}
          {!isInstructor && (
            <div className="print:hidden">
              <AllDoneSection />
            </div>
          )}

          {isInstructor && (
            <div className="bg-white rounded-xl border border-surface-200 shadow-sm p-4 print:hidden">
              <label htmlFor="tc-select-student" className="block text-xs font-medium text-surface-600 mb-1">Select Student:</label>
              <select id="tc-select-student" value={selectedUserId} onChange={e => setSelectedUserId(e.target.value)}
                className="input text-sm max-w-md">
                <option value="">Select a student…</option>
                {users.filter(u => u.role !== 'Instructor').map((u, idx) => (
                  <option key={u.user_id || `user-${idx}`} value={u.user_id}>
                    {u.last_name}, {u.first_name} ({u.role})
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="bg-white rounded-xl border border-surface-200 shadow-sm overflow-hidden">
            <div className="p-6">
              {!selectedUserId ? (
                <div className="text-center py-12 text-surface-400 text-sm">
                  {isInstructor ? 'Select a student to view their time card.' : 'Loading your time card…'}
                </div>
              ) : timeCard.loading ? (
                <div className="flex items-center justify-center py-16 text-surface-400 gap-2 text-sm">
                  <Loader2 size={16} className="animate-spin" aria-hidden="true" /> <span role="status">Loading time card…
                </span></div>
              ) : (
                <TimeCardContent
                  entries={timeCard.entries}
                  classSummary={timeCard.classSummary}
                  totalHours={timeCard.totalHours}
                  attendanceSummary={timeCard.attendanceSummary}
                  pendingEdits={timeCard.pendingEdits}
                  userName={selectedUserName}
                  dateRange={formatDateRange(startDate, endDate)}
                  isInstructor={isInstructor}
                  onEdit={entry => { setEditingEntry(entry); setShowEditModal(true) }}
                  onDelete={entry => setConfirmDelete(entry)}
                  onRequestEdit={entry => { setEditRequestEntry(entry); setShowEditRequestModal(true) }}
                  onPunchOut={async (entry) => {
                    const res = await actions.punchOutEntry(entry.record_id, entry.punch_in)
                    if (res?.success) timeCard.fetchTimeCard(selectedUserId, startDate, endDate)
                  }}
                  saving={actions.saving}
                  allDoneWeek={canMarkAllDone ? allDoneWeek : null}
                  onMarkAllDone={canMarkAllDone && allDoneWeek.single ? () => {
                    const firstTile = Object.entries(timeCard.classSummary || {}).find(([k]) => k !== 'Work Study')
                    setAllDoneTarget({
                      userId: selectedUserId,
                      name: selectedUserName,
                      fallbackClass: firstTile ? { classId: firstTile[1].classId || '', courseName: firstTile[0] } : null,
                      source: 'timecard',
                    })
                  } : null}
                />
              )}
            </div>
          </div>
        </>
      )}

      {/* ─── Class Weekly Report ───────────────────────────────────────── */}
      {tab === 'classweekly' && (
        <>
          <div className="bg-white rounded-xl border border-surface-200 shadow-sm p-4 print:hidden">
            <label htmlFor="tc-select-class" className="block text-xs font-medium text-surface-600 mb-1">Select Class:</label>
            <div className="flex items-center gap-3">
              <select id="tc-select-class" value={selectedClass} onChange={e => setSelectedClass(e.target.value)}
                className="input text-sm flex-1 max-w-md">
                <option value="">Select a class…</option>
                {classes
                  .filter(c => showInactiveClasses || c.status === 'Active')
                  .map(c => (
                    <option key={c.class_id} value={c.course_id}>
                      {c.course_id}{c.course_name ? ` — ${c.course_name}` : ''}
                      {c.status !== 'Active' ? ` (${c.semester || 'Inactive'})` : ''}
                    </option>
                  ))}
              </select>
              <label className="flex items-center gap-1.5 text-xs text-surface-500 cursor-pointer select-none whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={showInactiveClasses}
                  onChange={e => setShowInactiveClasses(e.target.checked)}
                  className="rounded border-surface-300 text-brand-600"
                />
                Show inactive
              </label>
            </div>
          </div>

          <div className="bg-white rounded-xl border border-surface-200 shadow-sm overflow-hidden">
            <div className="p-6">
              {!selectedClass ? (
                <div className="text-center py-12 text-surface-400 text-sm">Select a class to generate the report.</div>
              ) : classReport.loading ? (
                <div className="flex items-center justify-center py-16 text-surface-400 gap-2 text-sm">
                  <Loader2 size={16} className="animate-spin" aria-hidden="true" /> <span role="status">Loading class report…
                </span></div>
              ) : (
                <ClassWeeklyContent
                  students={classReport.students}
                  classInfo={classReport.classInfo}
                  dateRange={formatDateRange(startDate, endDate)}
                  allDoneWeek={canMarkAllDone ? allDoneWeek : null}
                  onMarkAllDone={canMarkAllDone && allDoneWeek.single ? (s) => setAllDoneTarget({
                    userId: s.userId,
                    name: s.fullName,
                    fallbackClass: classWeeklyFallbackClass,
                    source: 'classweekly',
                  }) : null}
                  onMarkSelectedAllDone={canMarkAllDone && allDoneWeek.single ? (list) => setAllDoneBulk({
                    students: list,
                    fallbackClass: classWeeklyFallbackClass,
                  }) : null}
                />
              )}
            </div>
          </div>
        </>
      )}

      {/* ─── Pending Time Entry Requests (Instructor) ─────────── */}
      {tab === 'pending' && isInstructor && (
        <PendingTimeRequestsPanel actions={actions} />
      )}

      {/* ─── GB Items (Instructor end-of-class gradebook export) ─────── */}
      {tab === 'gbitems' && isInstructor && (
        <>
          <div className="bg-white rounded-xl border border-surface-200 shadow-sm p-4 print:hidden">
            <label htmlFor="gb-class-select" className="block text-xs font-medium text-surface-600 mb-1">
              Select Class:
            </label>
            <div className="flex items-center gap-3 flex-wrap">
              <select
                id="gb-class-select"
                value={gbSelectedClass}
                onChange={e => setGbSelectedClass(e.target.value)}
                className="input text-sm flex-1 min-w-[260px] max-w-md"
                aria-describedby="gb-class-help"
              >
                <option value="">Select a class…</option>
                {classes
                  .filter(c => gbShowInactive || c.status === 'Active')
                  .map(c => (
                    <option key={c.class_id} value={c.course_id}>
                      {c.course_id}{c.course_name ? ` — ${c.course_name}` : ''}
                      {c.status !== 'Active' ? ` (${c.semester || 'Inactive'})` : ''}
                    </option>
                  ))}
              </select>
              <label className="flex items-center gap-1.5 text-xs text-surface-500 cursor-pointer select-none whitespace-nowrap">
                <input
                  type="checkbox"
                  checked={gbShowInactive}
                  onChange={e => setGbShowInactive(e.target.checked)}
                  className="rounded border-surface-300 text-brand-600"
                />
                Show inactive
              </label>
              {gbReportData && gbReportData.students.length > 0 && (
                <>
                  <button
                    onClick={() => exportGBToCsv(gbReportData)}
                    className="flex items-center gap-1.5 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:ring-offset-1"
                  >
                    <Download size={14} aria-hidden="true" /> Export CSV
                  </button>
                  <button
                    onClick={() => window.print()}
                    className="flex items-center gap-1.5 px-3 py-2 border border-surface-200 bg-white hover:bg-surface-50 text-surface-600 text-xs font-medium rounded-lg focus:outline-none focus:ring-2 focus:ring-brand-500 focus:ring-offset-1"
                  >
                    <Printer size={14} aria-hidden="true" /> Print
                  </button>
                </>
              )}
            </div>
            <p id="gb-class-help" className="text-[11px] text-surface-400 mt-2">
              Report covers the class start date through end date (finals week excluded when configured).
            </p>
          </div>

          <div className="bg-white rounded-xl border border-surface-200 shadow-sm overflow-hidden">
            <div className="p-6">
              {gbReportError ? (
                <div className="flex items-start gap-2 p-4 bg-amber-50 border border-amber-200 rounded-lg" role="alert">
                  <AlertTriangle size={16} className="text-amber-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                  <p className="text-sm text-amber-800">{gbReportError}</p>
                </div>
              ) : !gbSelectedClass ? (
                <div className="text-center py-12 text-surface-400 text-sm">
                  Select a class to view Gradebook Items.
                </div>
              ) : gbReportLoading ? (
                <div
                  className="flex flex-col items-center justify-center py-16 text-surface-500 gap-2 text-sm"
                  role="status"
                  aria-live="polite"
                  aria-busy="true"
                >
                  <Loader2 size={20} className="animate-spin text-brand-600" aria-hidden="true" />
                  <span>
                    Loading GB Items…
                    {gbProgress.total > 0 && ` (${gbProgress.current} of ${gbProgress.total})`}
                  </span>
                </div>
              ) : gbReportData ? (
                <GBItemsContent reportData={gbReportData} />
              ) : (
                <div className="text-center py-12 text-surface-400 text-sm">
                  No data available for this class.
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ─── Modals ────────────────────────────────────────────────────── */}
      {showAddModal && (
        <AddEntryModal userId={selectedUserId} classes={activeClasses} actions={actions}
          onClose={() => setShowAddModal(false)} onSaved={handleEntrySaved} />
      )}
      {showRequestModal && (
        <RequestEntryModal classes={activeClasses} actions={actions} profile={profile}
          onClose={() => setShowRequestModal(false)} onSubmitted={handleRequestSubmitted} />
      )}
      {showEditModal && editingEntry && (
        <EditEntryModal entry={editingEntry} classes={classes} actions={actions} profile={profile}
          onClose={() => { setShowEditModal(false); setEditingEntry(null) }} onSaved={handleEntrySaved} />
      )}
      {confirmDelete && (
        <ConfirmDeleteModal entry={confirmDelete} saving={actions.saving} classes={classes}
          onConfirm={() => handleDelete(confirmDelete.record_id)}
          onCancel={() => setConfirmDelete(null)} />
      )}
      {allDoneTarget && allDoneWeek.single && (
        <MarkAllDoneModal
          target={allDoneTarget}
          weekStart={allDoneWeek.weekStart}
          weekEnd={allDoneWeek.weekEnd}
          actions={actions}
          onClose={() => setAllDoneTarget(null)}
          onSaved={handleAllDoneSaved} />
      )}
      {allDoneBulk && allDoneWeek.single && (
        <BulkMarkAllDoneModal
          students={allDoneBulk.students}
          fallbackClass={allDoneBulk.fallbackClass}
          weekStart={allDoneWeek.weekStart}
          weekEnd={allDoneWeek.weekEnd}
          actions={actions}
          onClose={() => setAllDoneBulk(null)}
          onDone={handleAllDoneBulkDone} />
      )}
      {showReportModal && (
        <ReportModal
          profile={profile}
          isInstructor={isInstructor}
          users={users}
          classes={classes}
          selectedUserId={selectedUserId}
          onClose={() => setShowReportModal(false)}
          onGenerate={(data) => { setShowReportModal(false); setReportData(data) }}
          showInactiveDefault={showInactiveClasses}
        />
      )}
      {showEditRequestModal && editRequestEntry && (
        <RequestEditModal
          entry={editRequestEntry}
          actions={actions}
          profile={profile}
          classes={classes}
          onClose={() => { setShowEditRequestModal(false); setEditRequestEntry(null) }}
          onSubmitted={handleEditRequestSubmitted}
        />
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// REPORT MODAL — Individual OR Batch Class Report
// ═══════════════════════════════════════════════════════════════════════════════

function ReportModal({ profile, isInstructor, users, classes, selectedUserId, onClose, onGenerate, showInactiveDefault = false }) {
  const navigate = useNavigate()
  const today = toDateStr(new Date())
  const [reportMode, setReportMode] = useState('individual')
  const [reportStart, setReportStart] = useState(() => {
    const d = new Date(); d.setDate(d.getDate() - 30); return toDateStr(d)
  })
  const [reportEnd, setReportEnd] = useState(today)
  const [reportUserId, setReportUserId] = useState(
    isInstructor ? (selectedUserId || '') : (profile?.user_id || '')
  )
  const [reportClassId, setReportClassId] = useState('')
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState({ current: 0, total: 0 })
  const [showInactiveClasses, setShowInactiveClasses] = useState(showInactiveDefault)

  const handleGenerate = async () => {
    setLoading(true)
    setProgress({ current: 0, total: 0 })
    try {
      // Get grace period
      let gracePeriod = 10
      try {
        const gs = mustData(await supabase
          .from('settings').select('setting_value')
          .eq('setting_key', 'grace_period_minutes').maybeSingle(), 'settings.select')
        if (gs?.setting_value) gracePeriod = parseInt(gs.setting_value) || 10
      } catch {}

      // Get ALL class configs (including inactive) so historical reports work correctly
      const classesData = mustData(await supabase
        .from('classes').select('*'), 'classes.select')

      if (reportMode === 'individual') {
        // ── Individual Report ──────────────────────────────────────────
        if (!reportUserId) return

        const userData = mustData(await supabase
          .from('profiles')
          .select('user_id, first_name, last_name, email, classes, role, id')
          .eq('user_id', reportUserId).maybeSingle(), 'profiles.select')

        if (!userData) throw new Error('User not found')

        const result = await generateUserReport(userData, reportStart, reportEnd, gracePeriod, classesData)
        onGenerate({
          ...result,
          isBatch: false,
          generatedAt: new Date().toISOString(),
        })

      } else {
        // ── Batch Class Report ─────────────────────────────────────────
        if (!reportClassId) return

        // Find the class config (works for both active and inactive classes)
        const selectedClassConfig = (classesData || []).find(c => c.course_id === reportClassId)
        const selectedClassId = selectedClassConfig?.class_id || reportClassId

        // Get all active students enrolled in this class.
        // For inactive (historical) classes, students may have been moved to new classes
        // in their profile, so we also search time_clock records directly.
        const profilesData = mustData(await supabase
          .from('profiles')
          .select('user_id, first_name, last_name, email, classes, role, id, time_clock_only')
          .eq('status', 'Active')
          // utility admin never appears in people lists. (This filter used to sit
          // OUTSIDE mustData(), so it ran on the returned array and threw a
          // TypeError every time.)
          .neq('email', SUPER_ADMIN_EMAIL), 'profiles.select')

        // Check profile enrollment
        const enrolledByProfile = new Set(
          (profilesData || [])
            .filter(p => {
              if (p.role === 'Instructor') return false
              if (p.time_clock_only === 'Yes') return false
              const cls = (p.classes || '').split(',').map(c => c.trim())
              return cls.includes(reportClassId) || cls.includes(selectedClassId)
            })
            .map(p => p.user_id)
        )

        // For inactive classes: also find anyone who has time_clock records for this course
        // in the selected date range (catches students who were removed from the class)
        let enrolledByTimeClock = new Set()
        if (selectedClassConfig?.status !== 'Active') {
          const tcCheck = mustData(await supabase
            .from('time_clock')
            .select('user_id')
            .or(`course_id.eq.${reportClassId},class_id.eq.${selectedClassId}`)
            .gte('punch_in', reportStart)
            .lte('punch_in', reportEnd + 'T23:59:59'), 'time_clock.select')
          ;(tcCheck || []).forEach(r => { if (r.user_id) enrolledByTimeClock.add(r.user_id) })
        }

        const allEnrolledIds = new Set([...enrolledByProfile, ...enrolledByTimeClock])

        const enrolledStudents = (profilesData || [])
          .filter(p => allEnrolledIds.has(p.user_id))
          .sort((a, b) => {
            const nameA = `${a.last_name} ${a.first_name}`.toLowerCase()
            const nameB = `${b.last_name} ${b.first_name}`.toLowerCase()
            return nameA.localeCompare(nameB)
          })

        if (enrolledStudents.length === 0) throw new Error('No students enrolled in this class')

        setProgress({ current: 0, total: enrolledStudents.length })

        const studentReports = []
        for (let i = 0; i < enrolledStudents.length; i++) {
          setProgress({ current: i + 1, total: enrolledStudents.length })
          const student = enrolledStudents[i]
          try {
            const result = await generateUserReport(student, reportStart, reportEnd, gracePeriod, classesData)
            // Filter class reports to only the selected class
            const filteredClassReports = result.classReports.filter(cr => cr.courseId === reportClassId)
            studentReports.push({
              ...result,
              classReports: filteredClassReports,
              grandTotalHours: filteredClassReports.reduce((sum, cr) => sum + cr.totalHours, 0),
            })
          } catch (err) {
            console.warn(`Report failed for ${student.first_name} ${student.last_name}:`, err)
          }
        }

        onGenerate({
          isBatch: true,
          batchClassName: reportClassId,
          batchCourseName: selectedClassConfig?.course_name || '',
          studentReports,
          startDate: reportStart,
          endDate: reportEnd,
          gracePeriod,
          generatedAt: new Date().toISOString(),
          totalStudents: enrolledStudents.length,
        })
      }
    } catch (err) {
      console.error('Report generation error:', err)
    } finally {
      setLoading(false)
      setProgress({ current: 0, total: 0 })
    }
  }

  const isValid = reportMode === 'individual'
    ? (reportUserId && reportStart && reportEnd)
    : (reportClassId && reportStart && reportEnd)

  return (
    <ModalOverlay onClose={onClose} labelledBy="tc-report-title">
      <div className="bg-white rounded-xl w-full max-w-lg shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-8 h-8 rounded-lg bg-teal-100 flex items-center justify-center">
              <FileText size={16} className="text-teal-600" aria-hidden="true" />
            </div>
            <div>
              <h3 id="tc-report-title" className="font-semibold text-surface-900">Generate Attendance Report</h3>
              <p className="text-xs text-surface-400">Week-by-week breakdown with lab completion</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded-lg hover:bg-surface-100 text-surface-400 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><X size={18} aria-hidden="true" /></button>
        </div>
        <div className="px-5 py-5 space-y-4">

          {/* Mode Toggle — Instructor only */}
          {isInstructor && (
            <div>
              <label className="block text-xs font-medium text-surface-600 mb-1.5">Report Type</label>
              <div className="flex gap-2">
                <button type="button" aria-pressed={reportMode === 'individual'} onClick={() => setReportMode('individual')}
                  className={`flex-1 flex items-center justify-center gap-2 px-3 py-2.5 min-h-[44px] rounded-lg text-sm font-medium border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
                    reportMode === 'individual'
                      ? 'bg-teal-50 border-teal-300 text-teal-700'
                      : 'bg-white border-surface-200 text-surface-500 hover:bg-surface-50'
                  }`}>
                  <User size={15} aria-hidden="true" /> Individual Student
                </button>
                <button type="button" aria-pressed={reportMode === 'class'} onClick={() => setReportMode('class')}
                  className={`flex-1 flex items-center justify-center gap-2 px-3 py-2.5 min-h-[44px] rounded-lg text-sm font-medium border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
                    reportMode === 'class'
                      ? 'bg-teal-50 border-teal-300 text-teal-700'
                      : 'bg-white border-surface-200 text-surface-500 hover:bg-surface-50'
                  }`}>
                  <Users size={15} aria-hidden="true" /> Entire Class
                </button>
              </div>
            </div>
          )}

          {/* Individual: Student selector */}
          {reportMode === 'individual' && isInstructor && (
            <Field label="Student">
              <select value={reportUserId} onChange={e => setReportUserId(e.target.value)}
                className="input text-sm">
                <option value="">Select a student…</option>
                {users.filter(u => u.role !== 'Instructor').map((u, idx) => (
                  <option key={u.user_id || `user-${idx}`} value={u.user_id}>
                    {u.last_name}, {u.first_name} ({u.role})
                  </option>
                ))}
              </select>
            </Field>
          )}

          {/* Batch: Class selector */}
          {reportMode === 'class' && (
            <Field label="Class" htmlFor="tc-report-class">
              <div className="flex items-center gap-3">
                <select id="tc-report-class" value={reportClassId} onChange={e => setReportClassId(e.target.value)}
                  className="input text-sm flex-1">
                  <option value="">Select a class…</option>
                  {classes
                    .filter(c => showInactiveClasses || c.status === 'Active')
                    .map(c => (
                      <option key={c.class_id} value={c.course_id}>
                        {c.course_id}{c.course_name ? ` — ${c.course_name}` : ''}
                        {c.status !== 'Active' ? ` (${c.semester || 'Inactive'})` : ''}
                      </option>
                    ))}
                </select>
                <label className="flex items-center gap-1.5 text-xs text-surface-500 cursor-pointer select-none whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={showInactiveClasses}
                    onChange={e => { setShowInactiveClasses(e.target.checked); setReportClassId('') }}
                    className="rounded border-surface-300 text-brand-600"
                  />
                  Show inactive
                </label>
              </div>
            </Field>
          )}

          {/* Date Range */}
          <div className="grid grid-cols-2 gap-4">
            <Field label="Start Date">
              <input type="date" value={reportStart} onChange={e => setReportStart(e.target.value)} className="input text-sm" />
            </Field>
            <Field label="End Date">
              <input type="date" value={reportEnd} onChange={e => setReportEnd(e.target.value)} className="input text-sm" />
            </Field>
          </div>

          {/* Info box */}
          <div className="bg-surface-50 rounded-lg px-3 py-2.5 text-xs text-surface-500 flex items-start gap-2">
            <Calendar size={14} className="text-surface-400 mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              {reportMode === 'individual'
                ? 'The report will show a week-by-week breakdown of hours, attendance accountability, and lab completion status for each class.'
                : 'Generates a full report for every student enrolled in the selected class. Each student gets their own section with page breaks for printing.'
              }
            </span>
          </div>

          {/* Progress bar for batch */}
          {loading && progress.total > 0 && (
            <div>
              <div className="flex items-center justify-between text-xs text-surface-500 mb-1">
                <span>Generating reports…</span>
                <span>{progress.current} / {progress.total} students</span>
              </div>
              <div className="h-2 bg-surface-200 rounded-full overflow-hidden">
                <div className="h-full bg-teal-500 rounded-full transition-all duration-300"
                  style={{ width: `${(progress.current / progress.total) * 100}%` }} />
              </div>
            </div>
          )}
        </div>
        <div className="px-5 py-3 border-t border-surface-100 flex flex-wrap justify-end gap-2">
          {/* Metrics Report: the same student, every check in one place */}
          {reportMode === 'individual' && (
            <button type="button"
              onClick={() => {
                const u = isInstructor ? (users || []).find(x => x.user_id === reportUserId) : profile
                const email = u?.email || ''
                onClose()
                navigate(isInstructor && email ? `/metrics-report?student=${encodeURIComponent(email)}` : '/metrics-report')
              }}
              className="mr-auto px-3 py-2 rounded-lg text-sm text-brand-700 hover:bg-brand-50 border border-transparent inline-flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
              <ClipboardCheck size={14} aria-hidden="true" />
              Metrics Report
            </button>
          )}
          <button onClick={onClose}
            className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            Cancel
          </button>
          <button onClick={handleGenerate}
            disabled={loading || !isValid}
            className="px-4 py-2 rounded-lg text-sm font-medium bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            {loading ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <FileText size={14} aria-hidden="true" />}
            {loading && progress.total > 0
              ? `Generating ${progress.current}/${progress.total}…`
              : reportMode === 'class' ? 'Generate Class Report' : 'Generate Report'
            }
          </button>
        </div>
      </div>
    </ModalOverlay>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// REPORT VIEW — dispatches individual vs batch
// ═══════════════════════════════════════════════════════════════════════════════

function ReportView({ reportData, onClose }) {
  if (reportData.isBatch) return <BatchReportView reportData={reportData} onClose={onClose} />
  return <SingleReportView reportData={reportData} onClose={onClose} />
}

// ─── Single Student Report ───────────────────────────────────────────────────

function SingleReportView({ reportData, onClose }) {
  const r = reportData
  const [expandedClasses, setExpandedClasses] = useState({})
  const toggleExpand = (key) => setExpandedClasses(prev => ({ ...prev, [key]: !prev[key] }))

  return (
    <div className="p-4 lg:p-6 max-w-5xl mx-auto print:p-0 print:max-w-none">
      <div className="flex items-center justify-between mb-5 print:hidden">
        <button onClick={onClose}
          className="flex items-center gap-1.5 px-3 py-2 text-sm text-surface-600 hover:bg-surface-100 rounded-lg border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
          <ArrowLeft size={14} aria-hidden="true" /> Back to Time Cards
        </button>
        <button onClick={() => window.print()}
          className="flex items-center gap-1.5 px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white text-sm font-medium rounded-lg min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
          <Printer size={14} aria-hidden="true" /> Print Report
        </button>
      </div>

      <div className="bg-white rounded-xl border border-surface-200 shadow-sm print:shadow-none print:border-none print:rounded-none">
        <ReportHeader r={r} />
        <StudentInfoBar r={r} />
        <ReportClassSections classReports={r.classReports} expandedClasses={expandedClasses} toggleExpand={toggleExpand} />

        {r.classReports.length > 0 && (
          <div className="px-8 py-4 border-t-2 border-surface-200 flex justify-end items-center gap-3 print:border-t print:border-black">
            <span className="text-sm font-medium text-surface-600">Grand Total Hours:</span>
            <span className="text-2xl font-bold text-brand-600">{formatHours(r.grandTotalHours)}</span>
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Batch Class Report ──────────────────────────────────────────────────────

function BatchReportView({ reportData, onClose }) {
  const r = reportData
  const [expandedClasses, setExpandedClasses] = useState({})
  const [collapsedStudents, setCollapsedStudents] = useState({})
  const toggleExpand = (key) => setExpandedClasses(prev => ({ ...prev, [key]: !prev[key] }))
  const toggleStudent = (idx) => setCollapsedStudents(prev => ({ ...prev, [idx]: !prev[idx] }))

  // Class-wide summary
  const classSummary = useMemo(() => {
    const reports = r.studentReports || []
    let totalHours = 0, labsComplete = 0, labsTotal = 0, hoursMet = 0, hoursTotal = 0
    let allLate = 0, allEarly = 0, allWalkIns = 0, allWrongClass = 0, allNoShows = 0

    reports.forEach(sr => {
      totalHours += sr.grandTotalHours
      sr.classReports.forEach(cr => {
        cr.weeklyBreakdown.forEach(wk => {
          labsTotal++
          if (wk.labComplete) labsComplete++
          hoursTotal++
          if (wk.metHours || wk.requiredHoursMet) hoursMet++
        })
        allLate += cr.attendance.lateArrivals
        allEarly += cr.attendance.earlyDepartures
        allWalkIns += cr.attendance.walkIns
        allWrongClass += (cr.attendance.wrongClass || 0)
        allNoShows += cr.attendance.noShows
      })
    })

    return { totalStudents: reports.length, totalHours, labsComplete, labsTotal, hoursMet, hoursTotal, allLate, allEarly, allWalkIns, allWrongClass, allNoShows }
  }, [r.studentReports])

  return (
    <div className="p-4 lg:p-6 max-w-5xl mx-auto print:p-0 print:max-w-none">
      <div className="flex items-center justify-between mb-5 print:hidden">
        <button onClick={onClose}
          className="flex items-center gap-1.5 px-3 py-2 text-sm text-surface-600 hover:bg-surface-100 rounded-lg border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
          <ArrowLeft size={14} aria-hidden="true" /> Back to Time Cards
        </button>
        <button onClick={() => window.print()}
          className="flex items-center gap-1.5 px-4 py-2 bg-teal-600 hover:bg-teal-700 text-white text-sm font-medium rounded-lg min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
          <Printer size={14} aria-hidden="true" /> Print Report
        </button>
      </div>

      <div className="bg-white rounded-xl border border-surface-200 shadow-sm print:shadow-none print:border-none print:rounded-none">

        {/* Batch Header */}
        <div className="px-8 py-6 border-b-2 border-surface-200 print:border-b print:border-black">
          <div className="flex items-start justify-between">
            <div>
              <h1 className="text-2xl font-bold text-surface-900">Class Attendance Report</h1>
              <p className="text-sm text-surface-500 mt-1">RICT CMMS — Maintenance Program</p>
            </div>
            <div className="text-right text-xs text-surface-400">
              <p>Generated: {new Date(r.generatedAt).toLocaleDateString('en-US', {
                month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit'
              })}</p>
              <p className="mt-0.5">Grace Period: {r.gracePeriod} min</p>
            </div>
          </div>

          {/* Class Info Bar */}
          <div className="mt-4 bg-surface-50 rounded-lg px-4 py-3 flex flex-wrap items-center gap-x-8 gap-y-1 print:bg-gray-100">
            <div>
              <span className="text-xs text-surface-400">Class</span>
              <p className="text-sm font-semibold text-surface-900">{r.batchClassName}</p>
            </div>
            {r.batchCourseName && (
              <div>
                <span className="text-xs text-surface-400">Course Name</span>
                <p className="text-sm font-medium text-surface-700">{r.batchCourseName}</p>
              </div>
            )}
            <div>
              <span className="text-xs text-surface-400">Period</span>
              <p className="text-sm font-medium text-surface-700">
                {formatDateLong(r.startDate)} — {formatDateLong(r.endDate)}
              </p>
            </div>
            <div className="ml-auto">
              <span className="text-xs text-surface-400">Students</span>
              <p className="text-lg font-bold text-brand-600">{r.totalStudents}</p>
            </div>
          </div>

          {/* Class-Wide Summary Grid */}
          <div className={`mt-4 grid grid-cols-3 ${classSummary.allWrongClass > 0 ? 'sm:grid-cols-7' : 'sm:grid-cols-6'} gap-2`}>
            <ReportStatBox value={classSummary.totalStudents} label="Students" color="green" />
            <ReportStatBox value={formatHours(classSummary.totalHours)} label="Total Hours" color="green" />
            <ReportStatBox value={`${classSummary.labsComplete}/${classSummary.labsTotal}`} label="Labs Done" color="green" />
            <ReportStatBox value={classSummary.allLate} label="Late" color="red" />
            <ReportStatBox value={classSummary.allEarly} label="Left Early" color="amber" />
            <ReportStatBox value={classSummary.allWalkIns} label="Walk-ins" color="purple" />
            {classSummary.allWrongClass > 0 && (
              <ReportStatBox value={classSummary.allWrongClass} label="Wrong Class" color="orange" />
            )}
          </div>
        </div>

        {/* ─── Per-Student Sections ─────────────────────────────────────── */}
        {(r.studentReports || []).length === 0 ? (
          <div className="px-8 py-12 text-center text-surface-400 text-sm">No students found for this class.</div>
        ) : (
          <div>
            {r.studentReports.map((sr, sIdx) => {
              const isCollapsed = collapsedStudents[sIdx]
              return (
                <div key={sIdx} className={sIdx > 0 ? 'print:break-before-page' : ''}>
                  {/* Student Header (click to collapse on screen) */}
                  <div
                    className={`px-8 py-4 flex items-center justify-between cursor-pointer hover:bg-surface-50 print:cursor-default ${
                      sIdx > 0 ? 'border-t-2 border-surface-200' : ''
                    }`}
                    onClick={() => toggleStudent(sIdx)}
                  >
                    <div className="flex items-center gap-3">
                      <div className="w-8 h-8 rounded-full bg-brand-100 flex items-center justify-center text-brand-700 text-sm font-bold">
                        {sIdx + 1}
                      </div>
                      <div>
                        <h2 className="text-base font-bold text-surface-900">{sr.userName}</h2>
                        <p className="text-xs text-surface-400">{sr.userRole} · {sr.userEmail}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-3">
                      <div className="text-right">
                        <div className="text-lg font-bold text-surface-900">
                          {formatHours(sr.grandTotalHours)}
                          <span className="text-xs font-normal text-surface-400 ml-0.5">hrs</span>
                        </div>
                        {/* Quick status badges */}
                        {sr.classReports.length > 0 && (() => {
                          const cr = sr.classReports[0]
                          const att = cr.attendance
                          return (
                            <div className="flex items-center gap-1 mt-0.5">
                              {att.lateArrivals > 0 && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-100 text-red-700 text-[9px] font-bold" title="Late">{att.lateArrivals}L</span>
                              )}
                              {att.earlyDepartures > 0 && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-amber-100 text-amber-700 text-[9px] font-bold" title="Early">{att.earlyDepartures}E</span>
                              )}
                              {att.walkIns > 0 && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-purple-100 text-purple-700 text-[9px] font-bold" title="Walk-in (neutral)">{att.walkIns}W</span>
                              )}
                              {att.wrongClass > 0 && (
                                <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-orange-100 text-orange-700 text-[9px] font-bold" title="Wrong class (neutral)">{att.wrongClass}X</span>
                              )}
                              {att.lateArrivals === 0 && att.earlyDepartures === 0 && att.walkIns === 0 && (att.wrongClass || 0) === 0 && att.totalEntries > 0 && (
                                <span className="inline-flex items-center gap-0.5 text-[9px] font-semibold text-green-600"><CheckCircle2 size={10} aria-hidden="true" /></span>
                              )}
                            </div>
                          )
                        })()}
                      </div>
                      <div className="print:hidden text-surface-400">
                        {isCollapsed ? <ChevronDown size={18} aria-hidden="true" /> : <ChevronUp size={18} aria-hidden="true" />}
                      </div>
                    </div>
                  </div>

                  {/* Student Body (collapsible on screen, always visible in print) */}
                  <div className={isCollapsed ? 'hidden print:block' : ''}>
                    <ReportClassSections
                      classReports={sr.classReports}
                      expandedClasses={expandedClasses}
                      toggleExpand={toggleExpand}
                      studentPrefix={`s${sIdx}-`}
                      compact
                    />
                    {sr.classReports.length === 0 && (
                      <div className="px-8 py-4 text-center text-surface-400 text-xs bg-surface-50">
                        No time entries for this student in the selected date range.
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// SHARED REPORT COMPONENTS
// ═══════════════════════════════════════════════════════════════════════════════

function ReportHeader({ r }) {
  return (
    <div className="px-8 py-6 border-b-2 border-surface-200 print:border-b print:border-black">
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-2xl font-bold text-surface-900">Attendance Report</h1>
          <p className="text-sm text-surface-500 mt-1">RICT CMMS — Maintenance Program</p>
        </div>
        <div className="text-right text-xs text-surface-400">
          <p>Generated: {new Date(r.generatedAt).toLocaleDateString('en-US', {
            month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit'
          })}</p>
          <p className="mt-0.5">Grace Period: {r.gracePeriod} min</p>
        </div>
      </div>
    </div>
  )
}

function StudentInfoBar({ r }) {
  return (
    <div className="px-8 pt-4">
      <div className="bg-surface-50 rounded-lg px-4 py-3 flex flex-wrap items-center gap-x-8 gap-y-1 print:bg-gray-100">
        <div>
          <span className="text-xs text-surface-400">Student</span>
          <p className="text-sm font-semibold text-surface-900">{r.userName}</p>
        </div>
        <div>
          <span className="text-xs text-surface-400">Role</span>
          <p className="text-sm font-medium text-surface-700">{r.userRole}</p>
        </div>
        <div>
          <span className="text-xs text-surface-400">Period</span>
          <p className="text-sm font-medium text-surface-700">
            {formatDateLong(r.startDate)} — {formatDateLong(r.endDate)}
          </p>
        </div>
        <div className="ml-auto">
          <span className="text-xs text-surface-400">Total Hours</span>
          <p className="text-lg font-bold text-brand-600">{formatHours(r.grandTotalHours)}</p>
        </div>
      </div>
    </div>
  )
}

function ReportClassSections({ classReports, expandedClasses, toggleExpand, studentPrefix = '', compact = false }) {
  return (
    <div className={compact ? '' : 'divide-y divide-surface-100'}>
      {classReports.length === 0 ? (
        <div className="px-8 py-12 text-center text-surface-400 text-sm">
          No time entries found for this date range.
        </div>
      ) : (
        classReports.map((cr, idx) => (
          <div key={cr.courseId} className={`px-8 ${compact ? 'py-4' : 'py-6'} ${idx > 0 ? 'print:break-before-auto' : ''}`}>
            {/* Class Header */}
            <div className="flex items-center justify-between mb-4">
              <div>
                <h2 className={`${compact ? 'text-base' : 'text-lg'} font-bold text-surface-900`}>{cr.courseId}</h2>
                {cr.courseName && <p className="text-xs text-surface-500">{cr.courseName}</p>}
              </div>
              <div className="text-right">
                <div className={`${compact ? 'text-lg' : 'text-xl'} font-bold text-surface-900`}>
                  {formatHours(cr.totalHours)}
                  {cr.totalRequiredHours > 0 && (
                    <span className="text-xs font-normal text-surface-400 ml-1">/ {formatHours(cr.totalRequiredHours)} hrs</span>
                  )}
                </div>
                {cr.requiredHoursPerWeek > 0 && (
                  <p className="text-[10px] text-surface-400">
                    {formatHours(cr.requiredHoursPerWeek)} hrs/week × {cr.weeklyBreakdown.length} weeks
                    {(() => {
                      const adj = cr.weeklyBreakdown.filter(w => w.closure?.adjusted).length
                      return adj > 0 ? ` · ${adj} week${adj === 1 ? '' : 's'} adjusted for closures` : ''
                    })()}
                  </p>
                )}
                {cr.totalRequiredHours > 0 && (
                  <div className="mt-1">
                    {cr.totalHours >= cr.totalRequiredHours ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700 bg-green-100 px-2 py-0.5 rounded-full print:border print:border-green-300">
                        <CheckCircle2 size={11} aria-hidden="true" /> On Track
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full print:border print:border-amber-300">
                        <AlertTriangle size={11} aria-hidden="true" /> {formatHours(cr.totalRequiredHours - cr.totalHours)} hrs behind
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Progress Bar */}
            {cr.totalRequiredHours > 0 && (
              <div className="mb-4">
                <div className="h-2 bg-surface-200 rounded-full overflow-hidden print:border print:border-surface-300">
                  <div className={`h-full rounded-full transition-all ${
                    cr.totalHours >= cr.totalRequiredHours ? 'bg-green-500' : 'bg-amber-400'
                  }`} style={{ width: `${Math.min((cr.totalHours / cr.totalRequiredHours) * 100, 100)}%` }} />
                </div>
                <p className="text-[10px] text-surface-400 mt-1 text-right">
                  {Math.min(Math.round((cr.totalHours / cr.totalRequiredHours) * 100), 100)}% complete
                </p>
              </div>
            )}

            {/* Accountability Grid */}
            {cr.attendance.totalEntries > 0 && (
              <div className="mb-4">
                <h4 className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <Shield size={12} aria-hidden="true" /> Attendance Accountability
                </h4>
                <div className={`grid grid-cols-3 ${cr.attendance.wrongClass > 0 ? 'sm:grid-cols-7' : 'sm:grid-cols-6'} gap-2`}>
                  <ReportStatBox
                    value={`${cr.attendance.attendanceScore}%`} label="On-Time Score"
                    color={cr.attendance.attendanceScore >= 90 ? 'green' : cr.attendance.attendanceScore >= 70 ? 'amber' : 'red'}
                  />
                  <ReportStatBox value={cr.attendance.onTimeCount} label="On Time" color="green" />
                  <ReportStatBox value={cr.attendance.lateArrivals} label="Late" color="red"
                    sub={cr.attendance.totalLateMinutes > 0 ? formatMinutes(cr.attendance.totalLateMinutes) : null} />
                  <ReportStatBox value={cr.attendance.earlyDepartures} label="Left Early" color="amber"
                    sub={[
                      cr.attendance.totalEarlyMinutes > 0 ? formatMinutes(cr.attendance.totalEarlyMinutes) : null,
                      (cr.attendance.earlyDeparturesWaived || 0) > 0 ? `${cr.attendance.earlyDeparturesWaived} waived` : null,
                    ].filter(Boolean).join(' · ') || null} />
                  <ReportStatBox value={cr.attendance.walkIns} label="Walk-ins" color="purple" />
                  {cr.attendance.wrongClass > 0 && (
                    <ReportStatBox value={cr.attendance.wrongClass} label="Wrong Class" color="orange" />
                  )}
                  <ReportStatBox value={cr.attendance.noShows} label="No Shows" color="red" />
                </div>
              </div>
            )}

            {/* Weekly Breakdown Table */}
            {cr.weeklyBreakdown.length > 0 && (
              <div className="mb-4">
                <h4 className="text-xs font-semibold text-surface-500 uppercase tracking-wider mb-2 flex items-center gap-1.5">
                  <BookOpen size={12} aria-hidden="true" /> Weekly Breakdown
                </h4>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="bg-surface-50 text-left print:bg-gray-100">
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500">Week</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500">Dates</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-right">Hours</th>
                        {cr.requiredHoursPerWeek > 0 && (
                          <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">Req Met</th>
                        )}
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">Lab</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">Done</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">On Time</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">Late</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">Early</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center">Walk-in</th>
                        <th scope="col" className="px-2 py-2 font-semibold text-surface-500 text-center"
                          title="Per-week on-time score: starts at 100% if hours met or All Done given, otherwise scales by hours achieved; deducts 10% per Late/Early and 20% per No Show.">
                          Score
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-surface-100">
                      {cr.weeklyBreakdown.map((wk) => {
                        const hasEntries = wk.entries.length > 0
                        const hoursBehind = wk.requiredHours > 0 && wk.hours < wk.requiredHours
                        const expandKey = `${studentPrefix}${cr.courseId}-${wk.weekNumber}`
                        const isExpanded = expandedClasses[expandKey]

                        return (
                          <React.Fragment key={wk.weekNumber}>
                            <tr className={`${
                              wk.allDone ? 'bg-emerald-50/40' :
                              hoursBehind && hasEntries ? 'bg-amber-50/40' :
                              !hasEntries ? 'bg-surface-50/50' : ''
                            } hover:bg-surface-50 cursor-pointer print:cursor-default`}
                              onClick={() => toggleExpand(expandKey)}
                            >
                              <td className="px-2 py-2 font-semibold text-surface-700">
                                <button
                                  type="button"
                                  aria-expanded={!!isExpanded}
                                  aria-label={`${wk.isFinals ? 'Finals' : `Week ${wk.weekNumber}`}, ${isExpanded ? 'collapse' : 'expand'} details`}
                                  onClick={ev => { ev.stopPropagation(); toggleExpand(expandKey) }}
                                  className={`inline-flex items-center gap-1 min-h-[44px] px-1 -mx-1 rounded print:min-h-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${wk.isFinals ? 'text-red-600' : ''}`}
                                >
                                  {isExpanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                                  {wk.isFinals ? 'Finals' : `W${wk.weekNumber}`}
                                </button>
                              </td>
                              <td className="px-2 py-2 text-surface-500 whitespace-nowrap">
                                {formatDateShort(wk.startDate)} – {formatDateShort(wk.endDate)}
                              </td>
                              <td className="px-2 py-2 text-right font-semibold">
                                <span className={
                                  wk.hours === 0 ? 'text-surface-300' :
                                  hoursBehind ? 'text-amber-600' : 'text-surface-900'
                                }>
                                  {formatHours(wk.hours)}
                                </span>
                                {wk.requiredHours > 0 && (
                                  <span className="text-surface-400 font-normal ml-0.5">/{formatHours(wk.requiredHours)}</span>
                                )}
                                <ClosureBadge closure={wk.closure} nominalHours={wk.nominalRequiredHours} finals={wk.finalsRequirement} finalsHours={wk.baseRequiredHours} finalsSplit={wk.finalsSplit} examHours={wk.examHours} className="ml-1" />
                                <MakeupBadge hours={wk.makeupHours} className="ml-1" />
                              </td>
                              {cr.requiredHoursPerWeek > 0 && (
                                <td className="px-2 py-2 text-center">
                                  {wk.metHours || wk.requiredHoursMet ? (
                                    <CheckCircle2 size={14} className="text-green-500 mx-auto" aria-hidden="true" />
                                  ) : hasEntries ? (
                                    <AlertTriangle size={14} className="text-amber-500 mx-auto" aria-hidden="true" />
                                  ) : <span className="text-surface-300">—</span>}
                                </td>
                              )}
                              <td className="px-2 py-2 text-center">
                                {wk.labComplete ? (
                                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-blue-100 text-blue-700">
                                    <CheckCircle2 size={10} aria-hidden="true" /> Yes
                                  </span>
                                ) : <span className="text-surface-300 text-[10px]">—</span>}
                              </td>
                              <td className="px-2 py-2 text-center">
                                {wk.allDone ? (
                                  <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-100 text-emerald-700">
                                    <BadgeCheck size={10} aria-hidden="true" /> Yes
                                  </span>
                                ) : <span className="text-surface-300 text-[10px]">—</span>}
                              </td>
                              <td className="px-2 py-2 text-center">
                                {wk.attendance.onTimeCount > 0 ? (
                                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-green-100 text-green-700 text-[10px] font-bold">{wk.attendance.onTimeCount}</span>
                                ) : <span className="text-surface-300">—</span>}
                              </td>
                              <td className="px-2 py-2 text-center">
                                {wk.attendance.lateArrivals > 0 ? (
                                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-red-100 text-red-700 text-[10px] font-bold">{wk.attendance.lateArrivals}</span>
                                ) : <span className="text-surface-300">—</span>}
                              </td>
                              <td className="px-2 py-2 text-center">
                                {wk.attendance.earlyDepartures > 0 ? (
                                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-amber-100 text-amber-700 text-[10px] font-bold">{wk.attendance.earlyDepartures}</span>
                                ) : <span className="text-surface-300">—</span>}
                              </td>
                              <td className="px-2 py-2 text-center">
                                {wk.attendance.walkIns > 0 ? (
                                  <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-purple-100 text-purple-700 text-[10px] font-bold">{wk.attendance.walkIns}</span>
                                ) : <span className="text-surface-300">—</span>}
                              </td>
                              <td className="px-2 py-2 text-center">
                                {(() => {
                                  const sc = wk.attendance.attendanceScore
                                  if (sc === null || sc === undefined) return <span className="text-surface-300">—</span>
                                  const cls = sc >= 90 ? 'bg-green-100 text-green-700'
                                    : sc >= 70 ? 'bg-amber-100 text-amber-700'
                                    : 'bg-red-100 text-red-700'
                                  return (
                                    <span className={`inline-flex items-center justify-center px-1.5 py-0.5 rounded-full text-[10px] font-bold ${cls}`}
                                      aria-label={`Week score ${sc} percent`}>
                                      {sc}%
                                    </span>
                                  )
                                })()}
                              </td>
                            </tr>

                            {/* Expanded entries */}
                            {isExpanded && wk.entries.length > 0 && (
                              <tr>
                                <td colSpan={cr.requiredHoursPerWeek > 0 ? 11 : 10} className="p-0">
                                  <div className="bg-surface-50/50 px-4 py-2">
                                    <table className="w-full text-[11px]">
                                      <thead>
                                        <tr className="text-surface-400">
                                          <th scope="col" className="px-2 py-1 text-left font-medium">Date</th>
                                          <th scope="col" className="px-2 py-1 text-left font-medium">Scheduled</th>
                                          <th scope="col" className="px-2 py-1 text-left font-medium">Punch In</th>
                                          <th scope="col" className="px-2 py-1 text-left font-medium">Punch Out</th>
                                          <th scope="col" className="px-2 py-1 text-right font-medium">Hours</th>
                                          <th scope="col" className="px-2 py-1 text-left font-medium">Attendance</th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-surface-100">
                                        {wk.entries.map((e, eIdx) => {
                                          const f = e.flags || {}
                                          const isStillIn = e.status === 'Punched In'
                                          const isAllDone = e.entry_type === 'All Done'
                                          const isVolunteer = e.entry_type === 'Volunteer'
                                          return (
                                            <tr key={e.record_id || `we-${eIdx}`} className={
                                              f.isNoShow ? 'bg-red-50' : f.isLate ? 'bg-red-50/40' : f.isWrongClass ? 'bg-orange-50/40' : isAllDone ? 'bg-emerald-50/30' : ''
                                            }>
                                              <td className="px-2 py-1 text-surface-700">
                                                {formatDate(e.punch_in)}
                                                {isVolunteer && <span className="ml-1 text-[9px] px-1 py-0.5 rounded bg-purple-100 text-purple-700 font-medium">Vol</span>}
                                                {isAllDone && <span className="ml-1 text-[9px] px-1 py-0.5 rounded bg-emerald-100 text-emerald-700 font-medium">AD</span>}
                                              </td>
                                              <td className="px-2 py-1 text-surface-500">
                                                {f.scheduledStart !== null && f.scheduledStart !== undefined ? (
                                                  <span>{minutesToTimeStr(f.scheduledStart)} – {minutesToTimeStr(f.scheduledEnd)}</span>
                                                ) : f.isWalkIn ? (
                                                  <span className="text-purple-500 italic">No signup</span>
                                                ) : <span className="text-surface-300">—</span>}
                                              </td>
                                              <td className="px-2 py-1 text-surface-700">{formatTime(e.punch_in)}</td>
                                              <td className="px-2 py-1">
                                                {isStillIn ? <span className="text-green-600 font-medium">Still In</span>
                                                : f.isNoShow ? <span className="text-red-500">—</span>
                                                : <span className="text-surface-700">{formatTime(e.punch_out)}</span>}
                                              </td>
                                              <td className="px-2 py-1 text-right font-semibold text-surface-900">
                                                {f.isNoShow ? '0h' : formatHours(e.total_hours)}
                                              </td>
                                              <td className="px-2 py-1">
                                                <div className="flex flex-wrap gap-0.5">
                                                  {isAllDone ? (
                                                    <AttBadge color="emerald" icon={<CheckCircle2 size={9} aria-hidden="true" />} label="All Done" title={allDoneSourceText(e)} srText={allDoneSourceText(e)} />
                                                  ) : (
                                                    <>
                                                      {f.isOnTime && !f.isEarlyDeparture && <AttBadge color="green" icon={<CheckCircle2 size={9} aria-hidden="true" />} label="On Time" />}
                                                      {f.isLate && <AttBadge color="red" icon={<LogIn size={9} aria-hidden="true" />} label={`Late ${formatMinutes(f.lateMinutes)}`} />}
                                                      {f.isEarlyDeparture && <AttBadge color="amber" icon={<LogOut size={9} aria-hidden="true" />} label={`Early ${formatMinutes(f.earlyMinutes)}`} />}
                                                      {f.isWrongClass && (
                                                        <span title={f.wrongClassExpected ? `Should have been ${f.wrongClassExpected}` : 'Wrong class punch'}
                                                          aria-label={f.wrongClassExpected ? `Wrong class — should have been ${f.wrongClassExpected}` : 'Wrong class punch'}>
                                                          <AttBadge color="orange" icon={<AlertTriangle size={9} aria-hidden="true" />}
                                                            label={f.wrongClassExpected ? `Wrong Class (→ ${f.wrongClassExpected})` : 'Wrong Class'} />
                                                        </span>
                                                      )}
                                                      {f.isWalkIn && <AttBadge color="purple" icon={<Footprints size={9} aria-hidden="true" />} label="Walk-in" />}
                                                      {f.isNoShow && <AttBadge color="red" icon={<X size={9} aria-hidden="true" />} label="No Show" />}
                                                    </>
                                                  )}
                                                </div>
                                              </td>
                                            </tr>
                                          )
                                        })}
                                      </tbody>
                                    </table>
                                  </div>
                                </td>
                              </tr>
                            )}
                            {isExpanded && wk.entries.length === 0 && (
                              <tr>
                                <td colSpan={cr.requiredHoursPerWeek > 0 ? 11 : 10} className="p-0">
                                  <div className="bg-surface-50/50 px-6 py-3 text-center text-[11px] text-surface-400">
                                    No time entries this week
                                  </div>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-surface-50 font-semibold print:bg-gray-100">
                        <td className="px-2 py-2 text-surface-600">Totals</td>
                        <td className="px-2 py-2 text-surface-400 text-[10px]">{cr.weeklyBreakdown.length} weeks</td>
                        <td className="px-2 py-2 text-right text-surface-900">{formatHours(cr.totalHours)}</td>
                        {cr.requiredHoursPerWeek > 0 && (
                          <td className="px-2 py-2 text-center text-[10px] text-surface-500">{cr.weeksWithHours}/{cr.weeklyBreakdown.length}</td>
                        )}
                        <td className="px-2 py-2 text-center text-[10px] text-surface-500">{cr.weeksWithLab}/{cr.weeklyBreakdown.length}</td>
                        <td className="px-2 py-2 text-center text-[10px] text-surface-500">{cr.weeksDone}/{cr.weeklyBreakdown.length}</td>
                        <td colSpan={4}></td>
                        <td className="px-2 py-2 text-center">
                          {(() => {
                            const sc = cr.attendance.attendanceScore
                            if (sc === null || sc === undefined) return <span className="text-surface-300">—</span>
                            const cls = sc >= 90 ? 'bg-green-100 text-green-700'
                              : sc >= 70 ? 'bg-amber-100 text-amber-700'
                              : 'bg-red-100 text-red-700'
                            return (
                              <span className={`inline-flex items-center justify-center px-1.5 py-0.5 rounded-full text-[10px] font-bold ${cls}`}
                                title="Average of weekly scores in this period"
                                aria-label={`Period average score ${sc} percent`}>
                                {sc}%
                              </span>
                            )
                          })()}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            )}

            {/* Summary strip */}
            {cr.weeklyBreakdown.length > 0 && (
              <div className="flex flex-wrap items-center gap-3 text-[10px] text-surface-500 bg-surface-50 rounded-lg px-3 py-2 print:bg-gray-50">
                <span className="font-medium text-surface-600">Summary:</span>
                <span>Labs Completed: <strong className="text-blue-600">{cr.weeksWithLab}</strong> / {cr.weeklyBreakdown.length}</span>
                <span className="text-surface-300">|</span>
                <span>Hours Met: <strong className={cr.weeksWithHours === cr.weeklyBreakdown.length ? 'text-green-600' : 'text-amber-600'}>{cr.weeksWithHours}</strong> / {cr.weeklyBreakdown.length}</span>
                <span className="text-surface-300">|</span>
                <span>All Done: <strong className="text-emerald-600">{cr.weeksDone}</strong> / {cr.weeklyBreakdown.length}</span>
              </div>
            )}

            {cr.entries.length === 0 && cr.weeklyBreakdown.length === 0 && (
              <div className="text-center py-4 text-surface-400 text-xs bg-surface-50 rounded-lg">
                No time entries for this class in the selected date range.
              </div>
            )}
          </div>
        ))
      )}
    </div>
  )
}

function ReportStatBox({ value, label, color, sub }) {
  const colors = {
    green: 'bg-green-50 border-green-200 print:border-green-300',
    red: 'bg-red-50 border-red-200 print:border-red-300',
    amber: 'bg-amber-50 border-amber-200 print:border-amber-300',
    purple: 'bg-purple-50 border-purple-200 print:border-purple-300',
    orange: 'bg-orange-50 border-orange-200 print:border-orange-300',
  }
  const textColors = {
    green: 'text-green-600', red: 'text-red-600',
    amber: 'text-amber-600', purple: 'text-purple-600',
    orange: 'text-orange-600',
  }
  const isZero = value === 0 || value === '0'
  return (
    <div className={`text-center p-2 rounded-lg border ${isZero && color !== 'green' ? 'bg-surface-50 border-surface-200' : colors[color]}`}>
      <div className={`text-lg font-bold ${isZero && color !== 'green' ? 'text-surface-400' : textColors[color]}`}>{value}</div>
      <div className="text-[9px] font-medium text-surface-500 uppercase tracking-wider">{label}</div>
      {sub && <div className={`text-[9px] ${textColors[color]} mt-0.5`}>{sub}</div>}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// TIME CARD CONTENT (with attendance analysis)
// ═══════════════════════════════════════════════════════════════════════════════

function TimeCardContent({ entries, classSummary, totalHours, attendanceSummary, pendingEdits, userName, dateRange, isInstructor, onEdit, onDelete, onRequestEdit, onPunchOut, saving, allDoneWeek = null, onMarkAllDone = null }) {
  const as = attendanceSummary

  // ── Live hours overlay ──
  // Tick once a minute while any entry in view is still punched in today.
  // Realtime refetch replaces the live figure with the stored total_hours
  // the moment the student punches out.
  const [nowMs, setNowMs] = useState(() => Date.now())
  const todayStr = toDateStr(new Date(nowMs))
  const hasLive = useMemo(() => (entries || []).some(e => isLiveEntry(e, todayStr)), [entries, todayStr])
  useEffect(() => {
    if (!hasLive) return
    setNowMs(Date.now())
    const id = setInterval(() => setNowMs(Date.now()), 60000)
    return () => clearInterval(id)
  }, [hasLive])

  const live = useMemo(() => {
    const byRecord = {}
    const byClass = {}
    let total = 0
    if (!hasLive) return { byRecord, byClass, total }
    const fakeNow = nowFakeUtcMs(new Date(nowMs))
    ;(entries || []).forEach(e => {
      if (!isLiveEntry(e, todayStr)) return
      const hrs = liveElapsedHours(e.punch_in, fakeNow)
      if (hrs <= 0) return
      byRecord[e.record_id] = hrs
      total += hrs
      // Mirror the hook: volunteer time counts toward the total but not a class tile
      if (e.entry_type !== 'Volunteer') {
        const cls = e.course_id || e.class_id || 'Unknown'
        byClass[cls] = (byClass[cls] || 0) + hrs
      }
    })
    return { byRecord, byClass, total }
  }, [entries, hasLive, nowMs, todayStr])

  const displayTotalHours = (Number(totalHours) || 0) + live.total

  return (
    <div>
      <div className="text-center mb-6 pb-4 border-b-2 border-surface-100">
        <h3 className="text-xl font-bold text-surface-900">{userName}</h3>
        <p className="text-sm text-surface-500">{dateRange}</p>
      </div>

      {/* Accountability Summary */}
      {as.totalEntries > 0 && (
        <div className="mb-6">
          <h4 className="text-sm font-semibold text-surface-700 mb-3 flex items-center gap-2">
            <Shield size={15} className="text-brand-600" aria-hidden="true" /> Attendance Accountability
            {as.gracePeriod > 0 && (
              <span className="text-[10px] font-normal text-surface-400 bg-surface-100 px-2 py-0.5 rounded-full">
                {as.gracePeriod}min grace period
              </span>
            )}
          </h4>
          <div className={`grid grid-cols-2 sm:grid-cols-3 ${as.wrongClass > 0 ? 'lg:grid-cols-7' : 'lg:grid-cols-6'} gap-3`}>
            <div className={`text-center p-3 rounded-xl border ${
              as.attendanceScore >= 90 ? 'bg-green-50 border-green-200' :
              as.attendanceScore >= 70 ? 'bg-amber-50 border-amber-200' : 'bg-red-50 border-red-200'
            }`}>
              <div className={`text-2xl font-bold ${
                as.attendanceScore >= 90 ? 'text-green-600' :
                as.attendanceScore >= 70 ? 'text-amber-600' : 'text-red-600'
              }`}>{as.attendanceScore}%</div>
              <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">On-Time Score</div>
            </div>
            <div className="text-center p-3 rounded-xl bg-green-50 border border-green-200">
              <div className="text-2xl font-bold text-green-600">{as.onTimeCount}</div>
              <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">On Time</div>
            </div>
            <div className={`text-center p-3 rounded-xl border ${as.lateArrivals > 0 ? 'bg-red-50 border-red-200' : 'bg-surface-50 border-surface-200'}`}>
              <div className={`text-2xl font-bold ${as.lateArrivals > 0 ? 'text-red-600' : 'text-surface-400'}`}>{as.lateArrivals}</div>
              <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">Late</div>
              {as.totalLateMinutes > 0 && <div className="text-[10px] text-red-500 mt-0.5">{formatMinutes(as.totalLateMinutes)} total</div>}
            </div>
            <div className={`text-center p-3 rounded-xl border ${as.earlyDepartures > 0 ? 'bg-amber-50 border-amber-200' : 'bg-surface-50 border-surface-200'}`}
              title="Left Early counts the day's last punch-out only (breaks and lunches are ignored). Once the week's required hours are met, early departures are waived and no longer deducted.">
              <div className={`text-2xl font-bold ${as.earlyDepartures > 0 ? 'text-amber-600' : 'text-surface-400'}`}>{as.earlyDepartures}</div>
              <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">Left Early</div>
              {as.totalEarlyMinutes > 0 && <div className="text-[10px] text-amber-500 mt-0.5">{formatMinutes(as.totalEarlyMinutes)} total</div>}
              {(as.earlyDeparturesWaived || 0) > 0 && <div className="text-[10px] text-surface-500 mt-0.5">{as.earlyDeparturesWaived} waived — hours met</div>}
            </div>
            <div className={`text-center p-3 rounded-xl border ${as.walkIns > 0 ? 'bg-purple-50 border-purple-200' : 'bg-surface-50 border-surface-200'}`}
              title="Walk-ins (no signup that day) are neutral — they don't affect the on-time score">
              <div className={`text-2xl font-bold ${as.walkIns > 0 ? 'text-purple-600' : 'text-surface-400'}`}>{as.walkIns}</div>
              <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">Walk-ins</div>
              <div className="text-[9px] text-surface-400 mt-0.5">Neutral</div>
            </div>
            {as.wrongClass > 0 && (
              <div className="text-center p-3 rounded-xl border bg-orange-50 border-orange-200"
                title="Punched into a different class than their signup at that time — flagged but not penalized">
                <div className="text-2xl font-bold text-orange-600">{as.wrongClass}</div>
                <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">Wrong Class</div>
                <div className="text-[9px] text-surface-400 mt-0.5">Neutral</div>
              </div>
            )}
            <div className={`text-center p-3 rounded-xl border ${as.noShows > 0 ? 'bg-red-50 border-red-200' : 'bg-surface-50 border-surface-200'}`}>
              <div className={`text-2xl font-bold ${as.noShows > 0 ? 'text-red-600' : 'text-surface-400'}`}>{as.noShows}</div>
              <div className="text-[10px] font-medium text-surface-500 uppercase tracking-wider">No Shows</div>
            </div>
          </div>
        </div>
      )}

      {/* Class Summary */}
      {Object.keys(classSummary).length > 0 && (
        <div className="mb-6">
          {(() => {
            // Manual All Done (instructors with edit_time). Hidden once the week is
            // closed — the tiles already say "Week Closed by Instructor" and the
            // All Done row in the entry list is the undo.
            const weekAlreadyClosed = (entries || []).some(e => e.entry_type === 'All Done') ||
              Object.values(classSummary).some(d => d && d.allDone)
            const showButton = !!allDoneWeek && !weekAlreadyClosed && !!onMarkAllDone
            const showHint = !!allDoneWeek && !weekAlreadyClosed && !onMarkAllDone && !!allDoneWeek.reason
            return (
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <h4 className="text-sm font-semibold text-surface-700">Weekly Hours by Class</h4>
                {showButton && (
                  <button type="button" onClick={onMarkAllDone}
                    aria-label={`Mark ${userName || 'this student'} All Done for this week`}
                    className="print:hidden inline-flex items-center gap-1.5 px-3 py-2 min-h-[44px] rounded-lg text-xs font-medium border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                    <BadgeCheck size={14} aria-hidden="true" /> Mark week All Done
                  </button>
                )}
                {showHint && (
                  <span className="print:hidden text-xs text-surface-500">{allDoneWeek.reason}</span>
                )}
              </div>
            )
          })()}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {Object.entries(classSummary).map(([name, data]) => {
              // Stored hours + any in-progress time for today's open punch (display only)
              const liveHrs = live.byClass[name] || 0
              const shownHours = (Number(data.hours) || 0) + liveHrs
              const pct = data.requiredHours > 0 ? (shownHours / data.requiredHours) * 100 : 100
              // Week closed by instructor (All Done swipe or required_hours_met flag) overrides
              // the "behind" state — student is signed off for the week regardless of hours.
              const weekClosed = !!(data.allDone || data.requiredHoursMet)
              const isComplete = data.requiredHours > 0 && shownHours >= data.requiredHours
              const isBehind = data.requiredHours > 0 && shownHours < data.requiredHours && !weekClosed
              const isWorkStudyTile = name === 'Work Study'
              const tileGreen = isWorkStudyTile || isComplete || weekClosed
              return (
                <div key={name} className={`p-4 rounded-xl border-l-4 ${
                  tileGreen ? 'bg-green-50 border-green-500' :
                  isBehind ? 'bg-amber-50 border-amber-400' : 'bg-surface-50 border-brand-400'
                }`}>
                  <div className="text-sm font-semibold text-surface-800">{name}</div>
                  {isWorkStudyTile && <div className="text-xs text-green-600">Work Study Hours</div>}
                  {!isWorkStudyTile && data.courseName && <div className="text-xs text-surface-500">{data.courseName}</div>}
                  <div className="text-lg font-bold text-surface-900 mt-1">
                    {formatHours(shownHours)}
                    {data.requiredHours > 0 && <span className="text-xs font-normal text-surface-500 ml-1">/ {formatHours(data.requiredHours)} hrs</span>}
                    {liveHrs > 0 && <LivePill className="ml-1" />}
                    <ClosureBadge closure={data.closure} nominalHours={data.nominalRequiredHours} finals={data.finalsRequirement} finalsHours={data.baseRequiredHours} finalsSplit={data.finalsSplit} examHours={data.examHours} className="ml-1 align-middle" />
                    <MakeupBadge hours={data.makeupHours} className="ml-1 align-middle" />
                  </div>
                  {data.requiredHours > 0 && (
                    <div className="mt-2 h-1.5 bg-surface-200 rounded-full overflow-hidden" role="progressbar"
                      aria-valuenow={Math.min(Math.round(pct), 100)} aria-valuemin={0} aria-valuemax={100}
                      aria-label={`${name} progress: ${formatHours(shownHours)} of ${formatHours(data.requiredHours)} hours${liveHrs > 0 ? ' (includes time still in progress)' : ''}${data.finalsRequirement ? ' (finals week requirement)' : ''}${data.closureLabel ? ` (adjusted for closures: ${data.closureLabel})` : ''}${data.makeupHours > 0 ? ` (includes ${formatHours(data.makeupHours)} make-up)` : ''}`}>
                      <div className={`h-full rounded-full transition-all ${
                        tileGreen ? 'bg-green-500' : isBehind ? 'bg-amber-400' : 'bg-brand-500'
                      }`} style={{ width: `${weekClosed ? 100 : Math.min(pct, 100)}%` }} />
                    </div>
                  )}
                  {weekClosed && !isComplete && (
                    <div className="flex items-center gap-1 mt-2 text-green-600 text-xs font-medium" title="Instructor swiped All Done — week closed regardless of hours">
                      <BadgeCheck size={12} aria-hidden="true" /> Week Closed by Instructor
                    </div>
                  )}
                  {isComplete && !weekClosed && <div className="flex items-center gap-1 mt-2 text-green-600 text-xs font-medium"><CheckCircle2 size={12} aria-hidden="true" /> Complete</div>}
                  {isComplete && weekClosed && <div className="flex items-center gap-1 mt-2 text-green-600 text-xs font-medium"><CheckCircle2 size={12} aria-hidden="true" /> Complete</div>}
                  {isBehind && <div className="flex items-center gap-1 mt-2 text-amber-600 text-xs font-medium"><AlertTriangle size={12} aria-hidden="true" /> {formatHours(data.requiredHours - shownHours)} hrs behind</div>}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {/* Total Hours (includes in-progress time for today's open punch) */}
      <div className="flex justify-end items-center py-4 border-t-2 border-b-2 border-surface-100 mb-6">
        <span className="text-sm text-surface-600 font-medium">Total Hours:</span>
        <span className="text-2xl font-bold text-brand-600 ml-3" aria-live="polite" aria-atomic="true">
          {formatHours(displayTotalHours)}
          {live.total > 0 && <LivePill className="ml-2" />}
        </span>
      </div>

      {/* Entries Table */}
      <div>
        <h4 className="text-sm font-semibold text-surface-700 mb-3 flex items-center gap-2">
          <Timer size={15} aria-hidden="true" /> Time Entries ({entries.length})
        </h4>
        {entries.length === 0 ? (
          <div className="text-center py-8 text-surface-400 text-sm">No time entries found for this period.</div>
        ) : (
          <div className="overflow-x-auto -mx-6 px-6">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-surface-50 text-left">
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Date</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Class</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Scheduled</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Punch In</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Punch Out</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 text-right">Hours</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Status</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Attendance</th>
                  <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 w-20 print:hidden">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-100">
                {entries.map((e, idx) => {
                  const f = e.flags || {}
                  const isStillIn = e.status === 'Punched In'
                  // Open punch from today → hours accrue live. Open punch from a
                  // prior day → likely a forgotten punch-out; flag it for instructors.
                  const liveHrs = live.byRecord[e.record_id] || 0
                  const isStaleOpen = isStillIn && !e.punch_out && punchDateStr(e.punch_in) !== todayStr
                  const isVolunteer = e.entry_type === 'Volunteer'
                  const isWorkStudy = e.entry_type === 'Work Study'
                  const isAllDone = e.entry_type === 'All Done'
                  const rowBg = f.isNoShow ? 'bg-red-50' :
                    f.isLate ? 'bg-red-50/40' :
                    (f.isEarlyDeparture && !f.isEarlyWaived) ? 'bg-amber-50/40' :
                    f.isWrongClass ? 'bg-orange-50/40' :
                    f.isWalkIn ? 'bg-purple-50/30' :
                    isAllDone ? 'bg-emerald-50/30' :
                    isWorkStudy ? '' : ''

                  return (
                    <tr key={e.record_id || `entry-${idx}`} className={`hover:bg-surface-50 ${rowBg}`}>
                      <td className="px-3 py-2.5 text-surface-700 text-xs whitespace-nowrap">{formatDate(e.punch_in)}</td>
                      <td className="px-3 py-2.5 text-surface-700">
                        <span className="font-medium">{e.course_id || e.class_id}</span>
                        {classSummary[e.course_id || e.class_id]?.courseName && (
                          <span className="block text-[10px] text-surface-400">{classSummary[e.course_id || e.class_id].courseName}</span>
                        )}
                        {isVolunteer && <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-700 font-medium">Volunteer</span>}
                        {isWorkStudy && <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-green-100 text-green-700 font-medium">Work Study</span>}
                        {isAllDone && <span title={allDoneSourceText(e)} className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 font-medium">All Done<span className="sr-only"> ({allDoneSourceText(e)})</span></span>}
                      </td>
                      <td className="px-3 py-2.5 text-xs text-surface-500">
                        {f.scheduledStart !== null && f.scheduledStart !== undefined ? (
                          <span className="whitespace-nowrap">{minutesToTimeStr(f.scheduledStart)} – {minutesToTimeStr(f.scheduledEnd)}</span>
                        ) : f.isWalkIn ? (
                          <span className="text-purple-500 italic">No signup</span>
                        ) : <span className="text-surface-300">—</span>}
                      </td>
                      <td className="px-3 py-2.5 text-surface-700 text-xs">{formatTime(e.punch_in)}</td>
                      <td className="px-3 py-2.5 text-xs">
                        {isStaleOpen ? (
                          <span className="inline-flex items-center gap-1 text-amber-700 font-medium whitespace-nowrap"
                            title="Punched in on a prior day and never punched out — hours are not counted until an instructor punches this entry out">
                            <AlertTriangle size={11} aria-hidden="true" /> Still In — no punch-out
                          </span>
                        ) : isStillIn ? <span className="text-green-600 font-medium">Still In</span>
                        : f.isNoShow ? <span className="text-red-500 font-medium">—</span>
                        : <span className="text-surface-700">{formatTime(e.punch_out)}</span>}
                      </td>
                      <td className="px-3 py-2.5 text-surface-900 font-semibold text-xs text-right">
                        {f.isNoShow ? '0h'
                        : liveHrs > 0 ? (
                          <span className="text-green-700 italic whitespace-nowrap" title="In progress — updates every minute until punch-out">
                            {formatHours(liveHrs)}<span className="sr-only"> so far, still in progress</span>
                          </span>
                        )
                        : formatHours(e.total_hours)}
                      </td>
                      <td className="px-3 py-2.5"><PunchStatusBadge status={e.status} /></td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap gap-1">
                          {isWorkStudy ? (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-green-50 text-green-600 font-medium">Work Hours</span>
                          ) : isAllDone ? (
                            <AttBadge color="emerald" icon={<CheckCircle2 size={10} aria-hidden="true" />} label="All Done" title={allDoneSourceText(e)} />
                          ) : (
                            <>
                              {f.isOnTime && !f.isEarlyDeparture && <AttBadge color="green" icon={<CheckCircle2 size={10} aria-hidden="true" />} label="On Time" />}
                              {f.isLate && <AttBadge color="red" icon={<LogIn size={10} aria-hidden="true" />} label={`Late ${formatMinutes(f.lateMinutes)}`} />}
                              {f.isEarlyDeparture && !f.isEarlyWaived && <AttBadge color="amber" icon={<LogOut size={10} aria-hidden="true" />} label={`Left Early ${formatMinutes(f.earlyMinutes)}`} />}
                              {f.isEarlyDeparture && f.isEarlyWaived && (
                                <span title="Left early, but the week's required hours were met — not deducted from the on-time score">
                                  <AttBadge color="gray" icon={<LogOut size={10} aria-hidden="true" />} label={`Left Early ${formatMinutes(f.earlyMinutes)} · waived`} />
                                </span>
                              )}
                              {f.isEarlyApproved && (
                                <span title={`Early departure excused by ${e.early_departure_approved_by}`}>
                                  <AttBadge color="blue" icon={<CheckCircle2 size={10} aria-hidden="true" />} label={`Excused · ${e.early_departure_approved_by}`} />
                                </span>
                              )}
                              {f.isBreak && <span title="Punched out for a break and came back — not an early departure"><AttBadge color="gray" label="Break" /></span>}
                              {f.isWrongClass && (
                                <span title={f.wrongClassExpected ? `Signed up for ${f.wrongClassExpected} at this time — not penalized` : 'Punched into a different class than the signup — not penalized'}
                                  aria-label={f.wrongClassExpected ? `Wrong class — should have been ${f.wrongClassExpected}` : 'Wrong class punch'}>
                                  <AttBadge color="orange" icon={<AlertTriangle size={10} aria-hidden="true" />}
                                    label={f.wrongClassExpected ? `Wrong Class (→ ${f.wrongClassExpected})` : 'Wrong Class'} />
                                </span>
                              )}
                              {f.isWalkIn && <AttBadge color="purple" icon={<Footprints size={10} aria-hidden="true" />} label="Walk-in" />}
                              {f.isNoShow && <AttBadge color="red" icon={<X size={10} aria-hidden="true" />} label="No Show" />}
                            </>
                          )}
                        </div>
                      </td>
                      {isInstructor ? (
                        <td className="px-3 py-2.5 print:hidden">
                          <div className="flex gap-0.5">
                            {e.status === 'Punched In' && (
                              <button type="button" onClick={() => onPunchOut(e)} title="Punch Out Now" aria-label={`Punch out now, ${e.course_id || e.class_id || ''} ${formatDate(e.punch_in)}`} disabled={saving}
                                className="p-1.5 rounded-lg text-orange-500 hover:bg-orange-50 hover:text-orange-600 disabled:opacity-40 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><LogOut size={13} aria-hidden="true" /></button>
                            )}
                            <button type="button" onClick={() => onEdit(e)} title="Edit" aria-label={`Edit entry, ${e.course_id || e.class_id || ''} ${formatDate(e.punch_in)}`}
                              className="p-1.5 rounded-lg text-surface-400 hover:bg-surface-100 hover:text-brand-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><Edit3 size={13} aria-hidden="true" /></button>
                            <button type="button" onClick={() => onDelete(e)} title="Delete" aria-label={`Delete entry, ${e.course_id || e.class_id || ''} ${formatDate(e.punch_in)}`}
                              className="p-1.5 rounded-lg text-surface-400 hover:bg-red-50 hover:text-red-500 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><Trash2 size={13} aria-hidden="true" /></button>
                          </div>
                        </td>
                      ) : (
                        <td className="px-3 py-2.5 print:hidden">
                          {pendingEdits && pendingEdits[e.record_id] ? (
                            <span className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[10px] font-medium bg-purple-100 text-purple-700" title={`Pending edit request: ${pendingEdits[e.record_id].reason || ''}`}>
                              <MessageCircle size={10} aria-hidden="true" /> Pending
                            </span>
                          ) : (
                            <button type="button" onClick={() => onRequestEdit(e)} title="Request Edit" aria-label={`Request edit, ${e.course_id || e.class_id || ''} ${formatDate(e.punch_in)}`}
                              className="p-1.5 rounded-lg text-purple-400 hover:bg-purple-50 hover:text-purple-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center">
                              <FilePenLine size={13} aria-hidden="true" />
                            </button>
                          )}
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// CLASS WEEKLY REPORT
// ═══════════════════════════════════════════════════════════════════════════════

function ClassWeeklyContent({ students, classInfo, dateRange, allDoneWeek = null, onMarkAllDone = null, onMarkSelectedAllDone = null }) {
  // ── Bulk All Done selection (instructors with edit_time, single started week) ──
  // Only Behind students can be selected. Ticking a row saves nothing — the
  // bulk dialog has its own required confirmation.
  const selectable = !!onMarkSelectedAllDone
  const eligible = useMemo(() => students.filter(s => !s.metRequirement && s.userId), [students])
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  // Realtime refreshes replace `students` often — keep ticks that are still
  // eligible instead of clearing, so a refresh never undoes the selection.
  useEffect(() => {
    setSelectedIds(prev => {
      if (!selectable) return prev.size ? new Set() : prev
      const ok = new Set(eligible.map(s => s.userId))
      const next = new Set([...prev].filter(id => ok.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [eligible, selectable])
  const selectedStudents = eligible.filter(s => selectedIds.has(s.userId))
  const allEligibleSelected = eligible.length > 0 && selectedStudents.length === eligible.length
  const toggleOne = (id) => setSelectedIds(prev => {
    const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next
  })
  const toggleAll = () => setSelectedIds(allEligibleSelected ? new Set() : new Set(eligible.map(s => s.userId)))
  const selectAllRef = React.useRef(null)
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selectedStudents.length > 0 && !allEligibleSelected
  }, [selectedStudents.length, allEligibleSelected])

  const metCount = students.filter(s => s.metRequirement).length
  // Students counted as met only because the week was closed (All Done), not by hours
  const allDoneCount = students.filter(s => s.weekClosed && !s.hoursMet).length
  const totalStudents = students.length
  const totalLate = students.reduce((s, st) => s + st.lateCount, 0)
  const totalEarly = students.reduce((s, st) => s + st.earlyCount, 0)
  const totalWalkIns = students.reduce((s, st) => s + st.walkInCount, 0)

  // ── Time-on-lab averages ──
  // Students with no time logged are left out so an absence doesn't drag the
  // average toward zero; they're counted separately in the footer text.
  const timeStats = useMemo(() => {
    const hrs = (s) => Number(s.totalHours) || 0
    const logged = students.filter(s => hrs(s) > 0).map(hrs).sort((a, b) => a - b)
    const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0
    const median = logged.length === 0 ? 0
      : logged.length % 2 ? logged[(logged.length - 1) / 2]
      : (logged[logged.length / 2 - 1] + logged[logged.length / 2]) / 2
    // Signed off All Done = instructor confirmed the lab was finished
    const allDone = students.filter(s => s.weekClosed && hrs(s) > 0).map(hrs)
    const required = students.map(s => Number(s.requiredHours) || 0)
    return {
      count: logged.length,
      noTime: students.length - logged.length,
      avg: avg(logged),
      median,
      min: logged[0] || 0,
      max: logged[logged.length - 1] || 0,
      allDoneCount: allDone.length,
      allDoneAvg: avg(allDone),
      avgRequired: avg(required),
    }
  }, [students])

  return (
    <div>
      <div className="text-center mb-6 pb-4 border-b-2 border-surface-100">
        <h3 className="text-xl font-bold text-surface-900">{classInfo?.course_id || 'Class'} Weekly Report</h3>
        {classInfo?.course_name && <p className="text-sm text-surface-500">{classInfo.course_name}</p>}
        <p className="text-sm text-surface-500 mt-1">{dateRange}</p>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-6 gap-3 mb-6">
        <div className="text-center p-3 bg-surface-50 rounded-xl"><div className="text-2xl font-bold text-surface-900">{totalStudents}</div><div className="text-[10px] text-surface-500 uppercase">Enrolled</div></div>
        <div className="text-center p-3 bg-green-50 rounded-xl"><div className="text-2xl font-bold text-green-600">{metCount}</div><div className="text-[10px] text-surface-500 uppercase">Met Hours</div>{allDoneCount > 0 && <div className="text-[10px] text-emerald-700 mt-0.5">incl. {allDoneCount} All Done</div>}</div>
        <div className="text-center p-3 bg-amber-50 rounded-xl"><div className="text-2xl font-bold text-amber-600">{totalStudents - metCount}</div><div className="text-[10px] text-surface-500 uppercase">Below Hours</div></div>
        <div className="text-center p-3 bg-red-50 rounded-xl"><div className="text-2xl font-bold text-red-600">{totalLate}</div><div className="text-[10px] text-surface-500 uppercase">Late</div></div>
        <div className="text-center p-3 bg-amber-50 rounded-xl"><div className="text-2xl font-bold text-amber-600">{totalEarly}</div><div className="text-[10px] text-surface-500 uppercase">Left Early</div></div>
        <div className="text-center p-3 bg-purple-50 rounded-xl"><div className="text-2xl font-bold text-purple-600">{totalWalkIns}</div><div className="text-[10px] text-surface-500 uppercase">Walk-ins</div></div>
      </div>

      {students.length === 0 ? (
        <div className="text-center py-8 text-surface-400 text-sm">No students enrolled in this class.</div>
      ) : (
        <div className="overflow-x-auto">
          {selectable && eligible.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 print:hidden">
              <p className="text-xs text-surface-600" aria-live="polite">
                {selectedStudents.length > 0
                  ? `${selectedStudents.length} of ${eligible.length} behind student${eligible.length === 1 ? '' : 's'} selected`
                  : `Tick students who are Behind to mark several All Done at once.`}
              </p>
              <button type="button" disabled={selectedStudents.length === 0}
                onClick={() => onMarkSelectedAllDone(selectedStudents)}
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[44px] rounded-lg text-xs font-medium bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                <BadgeCheck size={14} aria-hidden="true" /> Mark selected All Done{selectedStudents.length > 0 ? ` (${selectedStudents.length})` : ''}
              </button>
            </div>
          )}
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-50 text-left">
                {selectable && (
                  <th scope="col" className="px-1 py-1 w-12 print:hidden">
                    <label className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] cursor-pointer">
                      <input ref={selectAllRef} type="checkbox" checked={allEligibleSelected} onChange={toggleAll}
                        disabled={eligible.length === 0}
                        aria-label={allEligibleSelected ? 'Clear selection' : 'Select all behind students'}
                        className="h-5 w-5 rounded border-surface-300 text-emerald-700 disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                    </label>
                  </th>
                )}
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Student</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Role</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 text-right">Hours</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 text-right">Required</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500">Status</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 text-center">Late</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 text-center">Early</th>
                <th scope="col" className="px-3 py-2.5 text-xs font-semibold text-surface-500 text-center">Walk-in</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-100">
              {students.map((s, idx) => (
                <tr key={s.userId || `student-${idx}`} className={`hover:bg-surface-50 ${!s.metRequirement ? 'bg-amber-50/50' : ''}`}>
                  {selectable && (
                    <td className="px-1 py-1 print:hidden">
                      {!s.metRequirement && s.userId ? (
                        <label className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] cursor-pointer">
                          <input type="checkbox" checked={selectedIds.has(s.userId)} onChange={() => toggleOne(s.userId)}
                            aria-label={`Select ${s.fullName}`}
                            className="h-5 w-5 rounded border-surface-300 text-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                        </label>
                      ) : <span className="sr-only">Not behind</span>}
                    </td>
                  )}
                  <td className="px-3 py-2.5 font-medium text-surface-800">{s.fullName}</td>
                  <td className="px-3 py-2.5 text-surface-500 text-xs">{s.role}</td>
                  <td className="px-3 py-2.5 text-right font-semibold text-surface-900">{formatHours(s.totalHours)}</td>
                  <td className="px-3 py-2.5 text-right text-surface-500">
                    {formatHours(s.requiredHours)}
                    <ClosureBadge closure={s.closure} nominalHours={s.nominalRequiredHours} finals={s.finalsRequirement} finalsHours={s.baseRequiredHours} finalsSplit={s.finalsSplit} examHours={s.examHours} className="ml-1" />
                    <MakeupBadge hours={s.makeupHours} className="ml-1" />
                  </td>
                  <td className="px-3 py-2.5">
                    {s.hoursMet ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-green-700 bg-green-100 px-2 py-0.5 rounded-full"><CheckCircle2 size={11} aria-hidden="true" /> Complete</span>
                    ) : s.weekClosed ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-full"
                        title="Instructor swiped All Done — week closed regardless of hours">
                        <BadgeCheck size={11} aria-hidden="true" /> Complete · All Done
                        <span className="sr-only"> (week closed by instructor regardless of hours)</span>
                      </span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 bg-amber-100 px-2 py-0.5 rounded-full"><AlertTriangle size={11} aria-hidden="true" /> Behind</span>
                        {onMarkAllDone && (
                          <button type="button" onClick={() => onMarkAllDone(s)}
                            aria-label={`Mark ${s.fullName} All Done for this week`}
                            className="print:hidden inline-flex items-center gap-1 px-2.5 min-h-[44px] rounded-lg text-xs font-medium border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                            <BadgeCheck size={12} aria-hidden="true" /> Mark All Done
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-center">
                    {s.lateCount > 0 ? <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-red-100 text-red-700 text-xs font-bold">{s.lateCount}</span> : <span className="text-surface-300">—</span>}
                  </td>
                  <td className="px-3 py-2.5 text-center">
                    {s.earlyCount > 0 ? <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-amber-100 text-amber-700 text-xs font-bold">{s.earlyCount}</span>
                      : (s.earlyWaivedCount || 0) > 0 ? <span className="inline-flex items-center justify-center min-w-6 h-6 px-1.5 rounded-full bg-surface-200 text-surface-600 text-xs font-semibold" title={`${s.earlyWaivedCount} early departure${s.earlyWaivedCount === 1 ? '' : 's'} waived — hours met`} aria-label={`${s.earlyWaivedCount} waived`}>{s.earlyWaivedCount}w</span>
                      : <span className="text-surface-300">—</span>}
                  </td>
                  <td className="px-3 py-2.5 text-center">
                    {s.walkInCount > 0 ? <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-purple-100 text-purple-700 text-xs font-bold">{s.walkInCount}</span> : <span className="text-surface-300">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
            {timeStats.count > 0 && (
              <tfoot className="print:[display:table-row-group]">
                <tr className="border-t-2 border-surface-200 bg-surface-50">
                  {selectable && <td className="print:hidden" aria-hidden="true" />}
                  <th scope="row" colSpan={2} className="px-3 py-3 text-left text-xs font-semibold text-surface-600 uppercase">Class average</th>
                  <td className="px-3 py-3 text-right font-bold text-surface-900">
                    {formatHours(timeStats.avg)}
                    <span className="sr-only"> average hours</span>
                  </td>
                  <td className="px-3 py-3 text-right text-surface-500">
                    {formatHours(timeStats.avgRequired)}
                    <span className="sr-only"> average required</span>
                  </td>
                  <td colSpan={4} className="px-3 py-3 text-xs text-surface-500">
                    {timeStats.count} of {totalStudents} student{totalStudents === 1 ? '' : 's'} with time logged
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
          <div className="mt-3 px-3 text-xs text-surface-600 space-y-1" aria-live="polite">
            {timeStats.count > 0 ? (
              <>
                <p>
                  <Clock size={12} className="inline -mt-0.5 mr-1 text-surface-400" aria-hidden="true" />
                  <span className="font-semibold text-surface-700">Average {formatHours(timeStats.avg)}</span>
                  {' · '}Median {formatHours(timeStats.median)}
                  {' · '}Range {formatHours(timeStats.min)} – {formatHours(timeStats.max)}
                  {timeStats.noTime > 0 && <> · {timeStats.noTime} student{timeStats.noTime === 1 ? '' : 's'} with no time left out</>}
                </p>
                {timeStats.allDoneCount > 0 && (
                  <p>
                    <BadgeCheck size={12} className="inline -mt-0.5 mr-1 text-emerald-600" aria-hidden="true" />
                    <span className="font-semibold text-emerald-800">Signed off All Done: {formatHours(timeStats.allDoneAvg)} average</span>
                    {' '}({timeStats.allDoneCount} student{timeStats.allDoneCount === 1 ? '' : 's'}) — time taken by students who finished the lab
                  </p>
                )}
              </>
            ) : (
              <p>No time logged for this class this week, so there is no average yet.</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// ADD / REQUEST / EDIT / DELETE MODALS
// ═══════════════════════════════════════════════════════════════════════════════

function AddEntryModal({ userId, classes, actions, onClose, onSaved }) {
  const [form, setForm] = useState({ classId: '', courseName: '', date: toDateStr(new Date()), punchIn: '08:00', punchOut: '16:00' })
  const handleClassChange = (e) => { const cn = e.target.value; const cls = classes.find(c => c.course_id === cn); setForm(f => ({ ...f, courseName: cn, classId: cls?.class_id || cn })) }
  // Construct timestamps with Z suffix so they're stored as UTC (local-as-UTC convention)
  const handleSave = async () => { if (!form.courseName) return; const res = await actions.addEntry(userId, form.classId, form.courseName, `${form.date}T${form.punchIn}:00Z`, `${form.date}T${form.punchOut}:00Z`); if (res?.success) onSaved() }
  return (
    <ModalOverlay onClose={onClose} labelledBy="tc-add-title">
      <div className="bg-white rounded-xl w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <h3 id="tc-add-title" className="font-semibold text-surface-900">Add Time Entry</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded-lg hover:bg-surface-100 text-surface-400 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><X size={18} aria-hidden="true" /></button>
        </div>
        <div className="px-5 py-4 space-y-4">
          <Field label="Class *"><select value={form.courseName} onChange={handleClassChange} className="input text-sm"><option value="">Select class…</option>{classes.map(c => <option key={c.class_id} value={c.course_id}>{c.course_id}{c.course_name ? ` — ${c.course_name}` : ''}</option>)}</select></Field>
          <Field label="Date *"><input type="date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} className="input text-sm" /></Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Punch In *"><input type="time" value={form.punchIn} onChange={e => setForm(f => ({ ...f, punchIn: e.target.value }))} className="input text-sm" /></Field>
            <Field label="Punch Out *"><input type="time" value={form.punchOut} onChange={e => setForm(f => ({ ...f, punchOut: e.target.value }))} className="input text-sm" /></Field>
          </div>
        </div>
        <div className="px-5 py-3 border-t border-surface-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">Cancel</button>
          <button onClick={handleSave} disabled={actions.saving || !form.courseName} className="px-4 py-2 rounded-lg text-sm font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">{actions.saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} Add Entry</button>
        </div>
      </div>
    </ModalOverlay>
  )
}

function RequestEntryModal({ classes, actions, profile, onClose, onSubmitted }) {
  const [form, setForm] = useState({ classId: '', courseName: '', date: toDateStr(new Date()), startTime: '08:00', endTime: '16:00', reason: '' })
  const enrolledClasses = useMemo(() => { if (!profile?.classes) return classes; const enrolled = (profile.classes || '').split(',').map(c => c.trim()).filter(Boolean); if (enrolled.length === 0) return classes; return classes.filter(c => enrolled.includes(c.class_id) || enrolled.includes(c.course_id)) }, [classes, profile?.classes])
  const handleClassChange = (e) => { const cn = e.target.value; const cls = classes.find(c => c.course_id === cn); setForm(f => ({ ...f, courseName: cn, classId: cls?.class_id || cn })) }
  const previewHours = useMemo(() => { if (!form.startTime || !form.endTime) return 0; const pi = new Date(`2000-01-01T${form.startTime}:00`); const po = new Date(`2000-01-01T${form.endTime}:00`); const hrs = (po - pi) / 3600000; return hrs > 0 ? Math.round(hrs * 60) / 60 : 0 }, [form.startTime, form.endTime])
  const handleSubmit = async () => { if (!form.courseName || !form.reason.trim()) return; const res = await actions.submitTimeRequest(form.classId, form.courseName, form.date, form.startTime, form.endTime, form.reason); if (res?.success) onSubmitted() }
  return (
    <ModalOverlay onClose={onClose} labelledBy="tc-request-title">
      <div className="bg-white rounded-xl w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <div><h3 id="tc-request-title" className="font-semibold text-surface-900">Request Time Entry</h3><p className="text-xs text-surface-400 mt-0.5">Requires instructor approval</p></div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded-lg hover:bg-surface-100 text-surface-400 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><X size={18} aria-hidden="true" /></button>
        </div>
        <div className="px-5 py-4 space-y-4">
          <Field label="Class *"><select value={form.courseName} onChange={handleClassChange} className="input text-sm"><option value="">Select class…</option>{enrolledClasses.map(c => <option key={c.class_id} value={c.course_id}>{c.course_id}{c.course_name ? ` — ${c.course_name}` : ''}</option>)}</select></Field>
          <Field label="Date *"><input type="date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} className="input text-sm" /></Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Start Time *"><input type="time" value={form.startTime} onChange={e => setForm(f => ({ ...f, startTime: e.target.value }))} className="input text-sm" /></Field>
            <Field label="End Time *"><input type="time" value={form.endTime} onChange={e => setForm(f => ({ ...f, endTime: e.target.value }))} className="input text-sm" /></Field>
          </div>
          {previewHours > 0 && <div className="flex items-center gap-2 text-sm text-surface-600 bg-surface-50 rounded-lg px-3 py-2"><Clock size={14} className="text-brand-500" aria-hidden="true" /> <span className="font-medium">{previewHours} hours</span></div>}
          <Field label="Reason *"><textarea value={form.reason} onChange={e => setForm(f => ({ ...f, reason: e.target.value }))} placeholder="Why are you requesting this manual entry?" rows={3} className="input text-sm resize-none" /></Field>
        </div>
        <div className="px-5 py-3 border-t border-surface-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">Cancel</button>
          <button onClick={handleSubmit} disabled={actions.saving || !form.courseName || !form.reason.trim()} className="px-4 py-2 rounded-lg text-sm font-medium bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">{actions.saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} <Send size={14} aria-hidden="true" /> Submit Request</button>
        </div>
      </div>
    </ModalOverlay>
  )
}

function RequestEditModal({ entry, actions, profile, classes, onClose, onSubmitted }) {
  const piDate = entry.punch_in ? new Date(entry.punch_in) : new Date()
  const poDate = entry.punch_out ? new Date(entry.punch_out) : null
  const isStillIn = !poDate  // student is currently punched in

  // Use UTC components (local-as-UTC convention)
  const currentPunchIn = `${String(piDate.getUTCHours()).padStart(2,'0')}:${String(piDate.getUTCMinutes()).padStart(2,'0')}`
  const currentPunchOut = poDate ? `${String(poDate.getUTCHours()).padStart(2,'0')}:${String(poDate.getUTCMinutes()).padStart(2,'0')}` : ''

  const [form, setForm] = useState({
    startTime: currentPunchIn,
    endTime: currentPunchOut,
    reason: ''
  })

  const previewHours = useMemo(() => {
    if (!form.startTime || !form.endTime) return 0
    const pi = new Date(`2000-01-01T${form.startTime}:00`)
    const po = new Date(`2000-01-01T${form.endTime}:00`)
    const hrs = (po - pi) / 3600000
    return hrs > 0 ? Math.round(hrs * 60) / 60 : 0
  }, [form.startTime, form.endTime])

  const currentHoursRaw = entry.total_hours ? Math.round(Number(entry.total_hours) * 60) / 60 : 0
  const currentHoursDisplay = formatHours(currentHoursRaw)

  // When still punched in, only the punch-in time matters for change detection
  const hasChanges = isStillIn
    ? form.startTime !== currentPunchIn
    : form.startTime !== currentPunchIn || form.endTime !== currentPunchOut

  const handleSubmit = async () => {
    if (!form.reason.trim()) return
    if (!hasChanges) return
    // Pass empty string for endTime when still punched in — hook handles it
    const res = await actions.submitEditRequest(entry, form.startTime, isStillIn ? '' : form.endTime, form.reason)
    if (res?.success) onSubmitted()
  }

  return (
    <ModalOverlay onClose={onClose} labelledBy="tc-request-edit-title">
      <div className="bg-white rounded-xl w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <div>
            <h3 id="tc-request-edit-title" className="font-semibold text-surface-900 flex items-center gap-2">
              <FilePenLine size={16} className="text-purple-500" aria-hidden="true" /> Request Time Edit
            </h3>
            <p className="text-xs text-surface-400 mt-0.5">An instructor will review your changes</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded-lg hover:bg-surface-100 text-surface-400 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><X size={18} aria-hidden="true" /></button>
        </div>
        <div className="px-5 py-4 space-y-4">
          {/* Current Entry Info */}
          <div className="bg-surface-50 rounded-lg px-3 py-3 space-y-1">
            <div className="text-[10px] font-semibold text-surface-400 uppercase tracking-wider mb-1">Current Entry</div>
            <div className="flex items-center gap-3 text-sm">
              <span className="text-surface-600"><strong>Date:</strong> {formatDate(entry.punch_in)}</span>
              <span className="text-surface-600"><strong>Class:</strong> {entry.course_id || entry.class_id}{(() => { const cn = (classes || []).find(c => c.course_id === (entry.course_id || entry.class_id))?.course_name; return cn ? ` (${cn})` : '' })()}</span>
            </div>
            <div className="flex items-center gap-3 text-sm">
              <span className="text-surface-600"><strong>In:</strong> {formatTime(entry.punch_in)}</span>
              <span className="text-surface-600"><strong>Out:</strong> {poDate ? formatTime(entry.punch_out) : 'Still In'}</span>
              <span className="text-surface-600"><strong>Hours:</strong> {currentHoursDisplay}</span>
            </div>
            <div className="text-[10px] text-surface-400 mt-1">Record: {entry.record_id}</div>
          </div>

          {/* Still-punched-in notice */}
          {isStillIn && (
            <div className="flex items-start gap-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
              <LogIn size={13} className="mt-0.5 shrink-0 text-blue-500" aria-hidden="true" />
              <span>You're currently punched in. Only your punch-in time can be corrected right now — punch-out will be recorded when you leave.</span>
            </div>
          )}

          {/* Proposed Changes */}
          <div className="border border-purple-200 rounded-lg px-3 py-3 bg-purple-50/30">
            <div className="text-[10px] font-semibold text-purple-500 uppercase tracking-wider mb-2">Proposed Changes</div>
            {isStillIn ? (
              <Field label="New Punch In *">
                <input type="time" value={form.startTime}
                  onChange={e => setForm(f => ({ ...f, startTime: e.target.value }))}
                  className={`input text-sm ${form.startTime !== currentPunchIn ? 'ring-2 ring-purple-300 border-purple-400' : ''}`} />
              </Field>
            ) : (
              <div className="grid grid-cols-2 gap-3">
                <Field label="New Punch In *">
                  <input type="time" value={form.startTime}
                    onChange={e => setForm(f => ({ ...f, startTime: e.target.value }))}
                    className={`input text-sm ${form.startTime !== currentPunchIn ? 'ring-2 ring-purple-300 border-purple-400' : ''}`} />
                </Field>
                <Field label="New Punch Out *">
                  <input type="time" value={form.endTime}
                    onChange={e => setForm(f => ({ ...f, endTime: e.target.value }))}
                    className={`input text-sm ${form.endTime !== currentPunchOut ? 'ring-2 ring-purple-300 border-purple-400' : ''}`} />
                </Field>
              </div>
            )}
            {previewHours > 0 && hasChanges && !isStillIn && (
              <div className="mt-2 flex items-center gap-2 text-sm">
                <Clock size={14} className="text-purple-500" aria-hidden="true" />
                <span className="text-surface-500">{currentHoursDisplay}</span>
                <span className="text-purple-500 font-medium">→</span>
                <span className="font-medium text-purple-700">{formatHours(previewHours)}</span>
                {previewHours > currentHoursRaw && (
                  <span className="text-[10px] text-green-600 font-medium bg-green-100 px-1.5 py-0.5 rounded-full">
                    +{formatHours(previewHours - currentHoursRaw)}
                  </span>
                )}
                {previewHours < currentHoursRaw && (
                  <span className="text-[10px] text-red-600 font-medium bg-red-100 px-1.5 py-0.5 rounded-full">
                    -{formatHours(currentHoursRaw - previewHours)}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Reason */}
          <Field label="Reason *">
            <textarea value={form.reason}
              onChange={e => setForm(f => ({ ...f, reason: e.target.value }))}
              placeholder="e.g. I forgot to punch in when I arrived at 8:00 AM"
              rows={3} className="input text-sm resize-none" />
          </Field>

          {!hasChanges && (
            <div className="text-xs text-amber-600 bg-amber-50 px-3 py-2 rounded-lg flex items-center gap-1.5">
              <AlertTriangle size={12} aria-hidden="true" /> Change at least one time to submit a request
            </div>
          )}
        </div>
        <div className="px-5 py-3 border-t border-surface-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">Cancel</button>
          <button onClick={handleSubmit}
            disabled={actions.saving || !form.reason.trim() || !hasChanges}
            className="px-4 py-2 rounded-lg text-sm font-medium bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            {actions.saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            <Send size={14} aria-hidden="true" /> Submit Request
          </button>
        </div>
      </div>
    </ModalOverlay>
  )
}

function EditEntryModal({ entry, classes, actions, profile, onClose, onSaved }) {
  // "Excuse early departure" — writes early_departure_approved_by (instructor
  // short name, same format the kiosk permission flow uses) or clears it.
  const approverName = profile ? `${profile.first_name || ''} ${(profile.last_name || '').charAt(0)}${profile.last_name ? '.' : ''}`.trim() : 'Instructor'
  const [excused, setExcused] = useState(!!entry.early_departure_approved_by)
  const excusedInitially = !!entry.early_departure_approved_by
  const piDate = entry.punch_in ? new Date(entry.punch_in) : new Date()
  const poDate = entry.punch_out ? new Date(entry.punch_out) : null
  // Use UTC components for local-as-UTC convention
  const piTimeStr = `${String(piDate.getUTCHours()).padStart(2,'0')}:${String(piDate.getUTCMinutes()).padStart(2,'0')}`
  const poTimeStr = poDate ? `${String(poDate.getUTCHours()).padStart(2,'0')}:${String(poDate.getUTCMinutes()).padStart(2,'0')}` : ''
  const piDateStr = `${piDate.getUTCFullYear()}-${String(piDate.getUTCMonth()+1).padStart(2,'0')}-${String(piDate.getUTCDate()).padStart(2,'0')}`
  const [form, setForm] = useState({ date: piDateStr, punchIn: piTimeStr, punchOut: poTimeStr, classId: entry.class_id || '', courseName: entry.course_id || '' })
  // Construct timestamps with Z suffix so they're stored as UTC (matching local-as-UTC convention)
  const handleSave = async () => {
    const piStr = `${form.date}T${form.punchIn}:00Z`
    const poStr = form.punchOut ? `${form.date}T${form.punchOut}:00Z` : null
    const updates = { punch_in: piStr, punch_out: poStr, class_id: form.classId, course_id: form.courseName }
    // Only touch the approval column when the toggle actually changed.
    if (excused !== excusedInitially) {
      updates.early_departure_approved_by = excused ? approverName : null
    }
    const res = await actions.updateEntry(entry.record_id, updates)
    if (res?.success) onSaved()
  }
  return (
    <ModalOverlay onClose={onClose} labelledBy="tc-edit-title">
      <div className="bg-white rounded-xl w-full max-w-md shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <h3 id="tc-edit-title" className="font-semibold text-surface-900">Edit Time Entry</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="p-1 rounded-lg hover:bg-surface-100 text-surface-400 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><X size={18} aria-hidden="true" /></button>
        </div>
        <div className="px-5 py-4 space-y-4">
          <Field label="Class"><select value={form.courseName} onChange={e => { const cn = e.target.value; const cls = classes.find(c => c.course_id === cn); setForm(f => ({ ...f, courseName: cn, classId: cls?.class_id || cn })) }} className="input text-sm"><option value="">Select class…</option>{classes.map(c => <option key={c.class_id} value={c.course_id}>{c.course_id}{c.course_name ? ` — ${c.course_name}` : ''}{c.status !== 'Active' ? ' (Inactive)' : ''}</option>)}</select></Field>
          <Field label="Date"><input type="date" value={form.date} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} className="input text-sm" /></Field>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Punch In"><input type="time" value={form.punchIn} onChange={e => setForm(f => ({ ...f, punchIn: e.target.value }))} className="input text-sm" /></Field>
            <Field label="Punch Out"><input type="time" value={form.punchOut} onChange={e => setForm(f => ({ ...f, punchOut: e.target.value }))} className="input text-sm" /></Field>
          </div>
          {entry.entry_type !== 'Volunteer' && entry.entry_type !== 'Work Study' && entry.entry_type !== 'All Done' && (
            <div className="rounded-lg border border-surface-200 bg-surface-50 px-3 py-2">
              <label htmlFor="tc-edit-excuse" className="flex items-start gap-3 cursor-pointer min-h-[44px]">
                <input id="tc-edit-excuse" type="checkbox" checked={excused} onChange={e => setExcused(e.target.checked)}
                  aria-describedby="tc-edit-excuse-help"
                  className="mt-1 h-5 w-5 rounded border-surface-300 text-brand-600 focus:ring-brand-500" />
                <span>
                  <span className="block text-sm font-medium text-surface-800">Excuse early departure</span>
                  <span id="tc-edit-excuse-help" className="block text-xs text-surface-500 mt-0.5">
                    {entry.early_departure_approved_by
                      ? `Currently excused by ${entry.early_departure_approved_by}. Uncheck to remove the excuse.`
                      : `Removes the Left Early penalty for this punch and records you (${approverName}) as the approver.`}
                  </span>
                </span>
              </label>
            </div>
          )}
          <p className="text-xs text-surface-400">Record ID: {entry.record_id}</p>
        </div>
        <div className="px-5 py-3 border-t border-surface-100 flex justify-end gap-2">
          <button onClick={onClose} className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">Cancel</button>
          <button onClick={handleSave} disabled={actions.saving} className="px-4 py-2 rounded-lg text-sm font-medium bg-brand-600 text-white hover:bg-brand-700 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">{actions.saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} Save Changes</button>
        </div>
      </div>
    </ModalOverlay>
  )
}

/**
 * MarkAllDoneModal — instructor marks a student's week All Done without a
 * badge swipe (WCAG 2.1 AA: labelled dialog via ModalOverlay, visible labels,
 * 44px targets, focus-visible rings, role="status" while loading,
 * role="alert" for errors, live note counter).
 *
 * Reads the student's week first (actions.loadAllDoneWeekContext) so it can
 * say "already marked" instead of writing a second marker, and default the
 * date to today (current week) or the student's last punch day that week
 * (else Friday). The date is limited to the week and never in the future.
 */
const NOOP = () => {}
function MarkAllDoneModal({ target, weekStart, weekEnd, actions, onClose, onSaved }) {
  const today = toDateStr(new Date())
  const isCurrentWeek = today >= weekStart && today <= weekEnd
  const maxDate = today < weekEnd ? today : weekEnd
  const friday = (() => {
    const d = new Date(weekStart + 'T00:00:00'); d.setDate(d.getDate() + 4); return toDateStr(d)
  })()

  const [ctx, setCtx] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [date, setDate] = useState(isCurrentWeek ? today : (friday <= maxDate ? friday : maxDate))
  const [note, setNote] = useState('')
  const [cancelSignups, setCancelSignups] = useState(true)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const c = await actions.loadAllDoneWeekContext(target.userId, weekStart, weekEnd)
        if (!alive) return
        setCtx(c)
        if (!isCurrentWeek && c.lastPunchDate && c.lastPunchDate >= weekStart && c.lastPunchDate <= maxDate) {
          setDate(c.lastPunchDate)
        }
      } catch (err) {
        if (alive) setLoadError(err.message || 'Could not load this week')
      }
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.userId, weekStart, weekEnd])

  const already = ctx?.existingAllDone || null
  const dateInvalid = !date || date < weekStart || date > maxDate
  const canSubmit = !!ctx && !already && !dateInvalid && confirmed && !actions.saving

  const handleSubmit = async (e) => {
    e?.preventDefault?.()
    if (dateInvalid) { setError(`Pick a date from ${formatDate(weekStart + 'T00:00:00Z')} to ${formatDate(maxDate + 'T00:00:00Z')}.`); return }
    if (!confirmed) { setError('Tick the confirmation box to mark All Done.'); return }
    setError('')
    const res = await actions.markWeekAllDone({
      userId: target.userId, date, weekStart, weekEnd,
      fallbackClass: target.fallbackClass, note,
      cancelSignups: isCurrentWeek && cancelSignups,
    })
    if (res?.success || res?.already) onSaved()
  }

  const studentName = target.name || 'this student'
  return (
    <ModalOverlay onClose={actions.saving ? NOOP : onClose} zIndex="z-[60]" labelledBy="tc-alldone-title">
      <form className="bg-white rounded-xl w-full max-w-md shadow-2xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()} onSubmit={handleSubmit}
        aria-describedby="tc-alldone-desc" noValidate>
        <div className="px-5 py-4 border-b border-surface-100 flex items-start justify-between gap-3">
          <div>
            <h3 id="tc-alldone-title" className="font-semibold text-surface-900">Mark All Done</h3>
            <p id="tc-alldone-desc" className="text-xs text-surface-500 mt-0.5">
              <strong className="text-surface-700">{studentName}</strong> · week of {formatDate(weekStart + 'T00:00:00Z')} – {formatDate(weekEnd + 'T00:00:00Z')}
            </p>
          </div>
          <button type="button" onClick={onClose} disabled={actions.saving} aria-label="Close"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-surface-500 hover:bg-surface-100 disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {!ctx && !loadError && (
            <div role="status" className="flex items-center gap-2 text-sm text-surface-500">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Checking this week…
            </div>
          )}
          {loadError && (
            <div role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{loadError}</div>
          )}
          {already && (
            <div role="status" className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 flex items-start gap-2">
              <BadgeCheck size={16} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span>Already marked All Done on {formatDate(already.punch_in)}. To undo it, delete the All Done row from the time card.</span>
            </div>
          )}

          {ctx && !already && (
            <>
              <p className="text-sm text-surface-600">
                Closes this week for every class on {studentName.split(' ')[0]}’s time card, the same as a badge swipe. Their hours are not changed.
              </p>

              <div>
                <label htmlFor="tc-alldone-date" className="block text-xs font-medium text-surface-700 mb-1">
                  Date to record it on <span className="text-red-600" aria-hidden="true">*</span><span className="sr-only">(required)</span>
                </label>
                <input id="tc-alldone-date" type="date" required value={date}
                  min={weekStart} max={maxDate}
                  onChange={e => { setDate(e.target.value); setError('') }}
                  aria-invalid={dateInvalid || undefined}
                  aria-describedby="tc-alldone-date-help"
                  className="w-full px-3 py-2 min-h-[44px] border border-surface-300 rounded-lg text-sm bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <p id="tc-alldone-date-help" className="text-xs text-surface-500 mt-1">
                  Must be in this week and not in the future. A Left Early flag on this day is cleared, as with a swipe.
                </p>
              </div>

              <div>
                <label htmlFor="tc-alldone-note" className="block text-xs font-medium text-surface-700 mb-1">Note (optional)</label>
                <textarea id="tc-alldone-note" rows={2} maxLength={500} value={note}
                  onChange={e => setNote(e.target.value)}
                  aria-describedby="tc-alldone-note-count"
                  placeholder="e.g. Finished the lab in class on Thursday"
                  className="w-full px-3 py-2 border border-surface-300 rounded-lg text-sm bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <p id="tc-alldone-note-count" className="text-xs text-surface-400 mt-1" aria-live="polite">{note.length}/500 · shown on the time card entry and in the audit log</p>
              </div>

              {isCurrentWeek && (
                <label htmlFor="tc-alldone-cancel" className="flex items-start gap-3 min-h-[44px] cursor-pointer">
                  <input id="tc-alldone-cancel" type="checkbox" checked={cancelSignups}
                    onChange={e => setCancelSignups(e.target.checked)}
                    className="mt-1 h-5 w-5 rounded border-surface-300 text-brand-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                  <span className="text-sm text-surface-700">
                    Cancel their remaining lab sign-ups this week (today onward)
                    <span className="block text-xs text-surface-500">Same as the badge swipe. Earlier days are never changed.</span>
                  </span>
                </label>
              )}

              <label htmlFor="tc-alldone-confirm" className="flex items-start gap-3 min-h-[44px] cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-2">
                <input id="tc-alldone-confirm" type="checkbox" checked={confirmed} required aria-required="true"
                  onChange={e => { setConfirmed(e.target.checked); setError('') }}
                  className="mt-1 h-5 w-5 rounded border-surface-300 text-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <span className="text-sm text-surface-800">
                  I confirm <strong>{studentName}</strong> is done for the week of {formatDate(weekStart + 'T00:00:00Z')} and should be marked All Done.
                  <span className="block text-xs text-surface-600">Required — nothing is saved until this is ticked.</span>
                </span>
              </label>
            </>
          )}

          {error && <div role="alert" className="text-sm text-red-700">{error}</div>}
        </div>

        <div className="px-5 py-3 border-t border-surface-100 flex justify-end gap-3">
          <button type="button" onClick={onClose} disabled={actions.saving}
            className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            {already ? 'Close' : 'Cancel'}
          </button>
          {!already && (
            <button type="submit" disabled={!canSubmit}
              className="px-4 py-2 rounded-lg text-sm font-medium bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
              {actions.saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <BadgeCheck size={14} aria-hidden="true" />}
              {actions.saving ? 'Saving…' : 'Mark All Done'}
            </button>
          )}
        </div>
      </form>
    </ModalOverlay>
  )
}

/**
 * BulkMarkAllDoneModal — mark several Behind students All Done for one week
 * (Class Weekly Report). One date, note and sign-up choice for everyone, a
 * required "I confirm…" tick, then one save per student (each one all-or-
 * nothing on the server), so one failure never blocks the rest. Students
 * already marked are reported and skipped, never doubled.
 * WCAG 2.1 AA: labelled dialog, focus trap via ModalOverlay, visible labels,
 * progress in role="status", per-student results in text (icon + words).
 */
function BulkMarkAllDoneModal({ students, fallbackClass, weekStart, weekEnd, actions, onClose, onDone }) {
  const today = toDateStr(new Date())
  const isCurrentWeek = today >= weekStart && today <= weekEnd
  const maxDate = today < weekEnd ? today : weekEnd
  const friday = (() => {
    const d = new Date(weekStart + 'T00:00:00'); d.setDate(d.getDate() + 4); return toDateStr(d)
  })()
  const [date, setDate] = useState(isCurrentWeek ? today : (friday <= maxDate ? friday : maxDate))
  const [note, setNote] = useState('')
  const [cancelSignups, setCancelSignups] = useState(true)
  const [confirmed, setConfirmed] = useState(false)
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)
  const [progress, setProgress] = useState(0)
  const [results, setResults] = useState(null)   // [{ student, status: 'ok'|'already'|'failed', detail }]

  const n = students.length
  const dateInvalid = !date || date < weekStart || date > maxDate
  const finished = !!results && !running

  const handleSubmit = async (e) => {
    e?.preventDefault?.()
    if (dateInvalid) { setError(`Pick a date from ${formatDate(weekStart + 'T00:00:00Z')} to ${formatDate(maxDate + 'T00:00:00Z')}.`); return }
    if (!confirmed) { setError('Tick the confirmation box to mark these students All Done.'); return }
    setError(''); setRunning(true); setProgress(0)
    const out = []
    for (let i = 0; i < students.length; i++) {
      const st = students[i]
      setProgress(i + 1)
      // eslint-disable-next-line no-await-in-loop
      const res = await actions.markWeekAllDone({
        userId: st.userId, date, weekStart, weekEnd, fallbackClass, note,
        cancelSignups: isCurrentWeek && cancelSignups, quiet: true,
      })
      if (res?.success) out.push({ student: st, status: 'ok', detail: res.cancelledCount ? `${res.cancelledCount} sign-up${res.cancelledCount === 1 ? '' : 's'} cancelled` : '' })
      else if (res?.already) out.push({ student: st, status: 'already', detail: res.recordedOn ? `already marked ${formatDate(res.recordedOn + 'T00:00:00Z')}` : 'already marked' })
      else out.push({ student: st, status: 'failed', detail: res?.error || 'not saved' })
    }
    setResults(out); setRunning(false)
  }

  const okCount = results ? results.filter(r => r.status === 'ok').length : 0
  const alreadyCount = results ? results.filter(r => r.status === 'already').length : 0
  const failCount = results ? results.filter(r => r.status === 'failed').length : 0

  return (
    <ModalOverlay onClose={running ? NOOP : (finished ? onDone : onClose)} zIndex="z-[60]" labelledBy="tc-bulk-alldone-title">
      <form className="bg-white rounded-xl w-full max-w-lg shadow-2xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()} onSubmit={handleSubmit}
        aria-describedby="tc-bulk-alldone-desc" noValidate>
        <div className="px-5 py-4 border-b border-surface-100 flex items-start justify-between gap-3">
          <div>
            <h3 id="tc-bulk-alldone-title" className="font-semibold text-surface-900">Mark {n} student{n === 1 ? '' : 's'} All Done</h3>
            <p id="tc-bulk-alldone-desc" className="text-xs text-surface-500 mt-0.5">
              Week of {formatDate(weekStart + 'T00:00:00Z')} – {formatDate(weekEnd + 'T00:00:00Z')}
            </p>
          </div>
          <button type="button" onClick={finished ? onDone : onClose} disabled={running} aria-label="Close"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-surface-500 hover:bg-surface-100 disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {!results && (
            <>
              <div>
                <h4 className="text-xs font-medium text-surface-700 mb-1">Students</h4>
                <ul className="max-h-40 overflow-y-auto rounded-lg border border-surface-200 divide-y divide-surface-100 text-sm" aria-label="Students to mark All Done">
                  {students.map(st => (
                    <li key={st.userId} className="px-3 py-1.5 flex items-center justify-between gap-2">
                      <span className="text-surface-800">{st.fullName}</span>
                      <span className="text-xs text-surface-500">{formatHours(st.totalHours)} / {formatHours(st.requiredHours)} hrs</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div>
                <label htmlFor="tc-bulk-alldone-date" className="block text-xs font-medium text-surface-700 mb-1">
                  Date to record it on <span className="text-red-600" aria-hidden="true">*</span><span className="sr-only">(required)</span>
                </label>
                <input id="tc-bulk-alldone-date" type="date" required value={date} min={weekStart} max={maxDate}
                  disabled={running}
                  onChange={e => { setDate(e.target.value); setError('') }}
                  aria-invalid={dateInvalid || undefined} aria-describedby="tc-bulk-alldone-date-help"
                  className="w-full px-3 py-2 min-h-[44px] border border-surface-300 rounded-lg text-sm bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <p id="tc-bulk-alldone-date-help" className="text-xs text-surface-500 mt-1">
                  Same day for every student. Must be in this week and not in the future; clears a Left Early flag on that day, as with a swipe.
                </p>
              </div>

              <div>
                <label htmlFor="tc-bulk-alldone-note" className="block text-xs font-medium text-surface-700 mb-1">Note (optional)</label>
                <textarea id="tc-bulk-alldone-note" rows={2} maxLength={500} value={note} disabled={running}
                  onChange={e => setNote(e.target.value)} aria-describedby="tc-bulk-alldone-note-count"
                  placeholder="e.g. Lab finished in class"
                  className="w-full px-3 py-2 border border-surface-300 rounded-lg text-sm bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <p id="tc-bulk-alldone-note-count" className="text-xs text-surface-400 mt-1" aria-live="polite">{note.length}/500 · added to each student's entry and the audit log</p>
              </div>

              {isCurrentWeek && (
                <label htmlFor="tc-bulk-alldone-cancel" className="flex items-start gap-3 min-h-[44px] cursor-pointer">
                  <input id="tc-bulk-alldone-cancel" type="checkbox" checked={cancelSignups} disabled={running}
                    onChange={e => setCancelSignups(e.target.checked)}
                    className="mt-1 h-5 w-5 rounded border-surface-300 text-brand-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                  <span className="text-sm text-surface-700">
                    Cancel their remaining lab sign-ups this week (today onward)
                    <span className="block text-xs text-surface-500">Same as the badge swipe. Earlier days are never changed.</span>
                  </span>
                </label>
              )}

              <label htmlFor="tc-bulk-alldone-confirm" className="flex items-start gap-3 min-h-[44px] cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-2">
                <input id="tc-bulk-alldone-confirm" type="checkbox" checked={confirmed} required aria-required="true" disabled={running}
                  onChange={e => { setConfirmed(e.target.checked); setError('') }}
                  className="mt-1 h-5 w-5 rounded border-surface-300 text-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <span className="text-sm text-surface-800">
                  I confirm these <strong>{n} student{n === 1 ? '' : 's'}</strong> are done for the week and should be marked All Done.
                  <span className="block text-xs text-surface-600">Required — nothing is saved until this is ticked.</span>
                </span>
              </label>
            </>
          )}

          {running && (
            <div role="status" aria-live="polite" className="flex items-center gap-2 text-sm text-surface-600">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Marking {progress} of {n}…
            </div>
          )}

          {results && (
            <div>
              <p role="status" className="text-sm font-medium text-surface-800 mb-2">
                {okCount} marked All Done{alreadyCount ? ` · ${alreadyCount} already marked` : ''}{failCount ? ` · ${failCount} not saved` : ''}.
              </p>
              <ul className="rounded-lg border border-surface-200 divide-y divide-surface-100 text-sm max-h-60 overflow-y-auto" aria-label="Results">
                {results.map(r => (
                  <li key={r.student.userId} className="px-3 py-1.5 flex items-start gap-2">
                    {r.status === 'ok' && <CheckCircle2 size={14} className="mt-0.5 text-emerald-600 shrink-0" aria-hidden="true" />}
                    {r.status === 'already' && <BadgeCheck size={14} className="mt-0.5 text-surface-500 shrink-0" aria-hidden="true" />}
                    {r.status === 'failed' && <AlertTriangle size={14} className="mt-0.5 text-red-600 shrink-0" aria-hidden="true" />}
                    <span>
                      <span className="text-surface-800">{r.student.fullName}</span>
                      {' — '}
                      <span className={r.status === 'failed' ? 'text-red-700' : 'text-surface-600'}>
                        {r.status === 'ok' ? 'Marked All Done' : r.status === 'already' ? 'Skipped' : 'Not saved'}
                        {r.detail ? ` (${r.detail})` : ''}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
              {failCount > 0 && <p className="text-xs text-surface-600 mt-2">Students not saved are still Behind and can be tried again.</p>}
            </div>
          )}

          {error && <div role="alert" className="text-sm text-red-700">{error}</div>}
        </div>

        <div className="px-5 py-3 border-t border-surface-100 flex justify-end gap-3">
          {finished ? (
            <button type="button" onClick={onDone}
              className="px-4 py-2 rounded-lg text-sm font-medium bg-brand-600 text-white hover:bg-brand-700 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
              Done
            </button>
          ) : (
            <>
              <button type="button" onClick={onClose} disabled={running}
                className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] disabled:opacity-40 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                Cancel
              </button>
              <button type="submit" disabled={running || !confirmed || dateInvalid || n === 0}
                className="px-4 py-2 rounded-lg text-sm font-medium bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                {running ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <BadgeCheck size={14} aria-hidden="true" />}
                {running ? 'Saving…' : `Mark ${n} All Done`}
              </button>
            </>
          )}
        </div>
      </form>
    </ModalOverlay>
  )
}

function ConfirmDeleteModal({ entry, saving, classes, onConfirm, onCancel }) {
  const classId = entry.course_id || entry.class_id
  const classConfig = (classes || []).find(c => c.course_id === classId || c.class_id === classId)
  const className = classConfig?.course_name || ''
  // The All Done marker row is the only record of an All Done swipe (the
  // Weekly Labs Tracker was retired 2026-09), so deleting it IS the undo.
  // Say so plainly instead of the generic "delete entry" wording.
  const isAllDone = entry.entry_type === 'All Done'
  const studentName = (entry.user_name || '').trim() || 'this student'
  // Swipe markers read "All Done — released by <name>"; manual ones from this
  // page read "All Done — marked by <name> on Time Cards[ · note]".
  const manualAllDone = /^All Done — marked by /.test(entry.description || '')
  const swipedBy = (entry.description || '').replace(/^All Done — (released|marked) by /, '').trim()
  return (
    <ModalOverlay onClose={onCancel} zIndex="z-[60]" labelledBy="tc-delete-title">
      <div className="bg-white rounded-xl w-full max-w-sm shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100"><h3 id="tc-delete-title" className="font-semibold text-surface-900">{isAllDone ? 'Undo All Done' : 'Delete Time Entry'}</h3></div>
        <div className="px-5 py-4 text-center">
          {isAllDone ? (
            <>
              <p className="text-sm text-surface-700">
                This will undo the All Done for <strong>{studentName}</strong> on {formatDate(entry.punch_in)}{swipedBy ? <span className="text-xs text-surface-400"> ({manualAllDone ? 'marked by' : 'swiped by'} {swipedBy})</span> : null}.
              </p>
              <p className="text-xs text-surface-500 mt-2">
                Their Time Card and Dashboard will show the day as not done, and left-early checks apply again. Lab signups that were cancelled at swipe time stay cancelled. The student's own punches are not affected.
              </p>
              <p className="text-xs text-surface-400 mt-1">They can be swiped or marked All Done again if needed.</p>
            </>
          ) : (
            <>
              <p className="text-sm text-surface-600">Delete entry for <strong>{classId}</strong>{className && <span className="text-xs text-surface-400"> ({className})</span>} on {formatDate(entry.punch_in)}?</p>
              <p className="text-xs text-surface-400 mt-1">This cannot be undone.</p>
            </>
          )}
        </div>
        <div className="px-5 py-3 border-t border-surface-100 flex justify-center gap-3">
          <button onClick={onCancel} className="px-4 py-2 rounded-lg text-sm text-surface-600 hover:bg-surface-100 border border-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">Cancel</button>
          <button onClick={onConfirm} disabled={saving} className="px-4 py-2 rounded-lg text-sm font-medium bg-red-500 text-white hover:bg-red-600 disabled:opacity-40 flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">{saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />} {isAllDone ? 'Undo All Done' : 'Delete'}</button>
        </div>
      </div>
    </ModalOverlay>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// SHARED UI COMPONENTS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * ModalOverlay — shared modal shell (WCAG 2.1 AA).
 *   • role="dialog" + aria-modal + aria-labelledby (pass the heading id as labelledBy)
 *   • useDialogA11y: focus moves in on open, Tab is trapped, Escape closes,
 *     focus returns to the opener on close (stacked dialogs handled by the hook)
 *   • Click on the backdrop closes; clicks inside the card do not
 */
function ModalOverlay({ children, onClose, zIndex = 'z-50', labelledBy }) {
  const dialogRef = useDialogA11y(true, onClose)
  return (
    <div className={`fixed inset-0 bg-black/40 ${zIndex} flex items-center justify-center p-4`} onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy}
        className="w-full flex items-center justify-center"
        onClick={e => { if (e.target === e.currentTarget) onClose?.() }}
      >
        {children}
      </div>
    </div>
  )
}

// Field (label wrapper with id injection, WCAG 1.3.1 / 4.1.2) now comes from
// @/components/ui — see the import at the top of this file.

// ═══════════════════════════════════════════════════════════════════════════════
// GB ITEMS — Gradebook export view (Attendance %, On Track %, WOC Ratio,
// Volunteer Hours)
// ═══════════════════════════════════════════════════════════════════════════════

// "On Track %" — the same per-week attendance scores as Attendance %, but
// averaged over only the weeks that have elapsed as of `asOfDate` (YYYY-MM-DD,
// local). Attendance % averages every week in the class window, so mid-term a
// perfect student reads e.g. 7/8 = 88%; On Track % reads 100% on any day.
//
// A week is counted when it has started AND either:
//   • its end date has passed (the week is over), or
//   • the student has already closed it — hours met, All Done, or
//     required_hours_met — so a finished current week counts right away.
// A current week the student hasn't finished yet is left out (not penalized
// until it actually ends). Weeks that haven't started are never counted — the
// start-date guard matters because a zero-requirement week reports metHours
// as true before it is even reached.
function computeGBOnTrack(weeklyBreakdown, asOfDate) {
  const weeks = Array.isArray(weeklyBreakdown) ? weeklyBreakdown : []
  const counted = weeks.filter(w =>
    w.startDate && w.startDate <= asOfDate && (
      (w.endDate && w.endDate < asOfDate) || w.metHours || w.allDone || w.requiredHoursMet
    )
  )
  const score = counted.length > 0
    ? Math.round(counted.reduce((sum, w) => sum + (w.attendance?.attendanceScore || 0), 0) / counted.length)
    : null
  return { score, weeksCounted: counted.length, totalWeeks: weeks.length }
}

function GBItemsContent({ reportData }) {
  const { classConfig, dateRange, volunteerWindow, students, generatedAt, asOfDate } = reportData

  const formatDateLocal = (s) => {
    if (!s) return '—'
    const d = new Date(s + 'T00:00:00')
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
  }
  const finalsExcluded = !!classConfig.finals_start

  // Volunteer window may differ from class window because volunteer hours are
  // graded program-wide (not per-class). Show that explicitly when it differs.
  const volWindowDiffers = volunteerWindow && (
    volunteerWindow.start !== dateRange.start || volunteerWindow.end !== dateRange.end
  )

  // Stat tone helper: contrast-safe class trio matched to the existing palette.
  // Color is paired with bold weight so the meaning is conveyed by more than
  // hue alone (WCAG 2.1 SC 1.4.1).
  const scoreTone = (v) => {
    if (v == null) return 'text-surface-400'
    if (v >= 90) return 'text-green-700 font-semibold'
    if (v >= 70) return 'text-amber-700 font-semibold'
    return 'text-red-700 font-semibold'
  }

  return (
    <div>
      {/* Header */}
      <div className="mb-4 pb-4 border-b border-surface-200 flex items-start justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-lg font-bold text-surface-900">
            {classConfig.course_id} — Gradebook Items
          </h2>
          {classConfig.course_name && (
            <p className="text-xs text-surface-500">{classConfig.course_name}</p>
          )}
          <p className="text-xs text-surface-500 mt-1">
            {formatDateLocal(dateRange.start)} — {formatDateLocal(dateRange.end)}
            {finalsExcluded && (
              <span className="ml-2 text-surface-400">(finals week excluded)</span>
            )}
          </p>
          {asOfDate && (
            <p className="text-xs text-surface-500 mt-0.5">
              On Track % counts weeks elapsed as of {formatDateLocal(asOfDate)}
            </p>
          )}
        </div>
        <div className="text-right">
          <p className="text-[11px] text-surface-400">Generated</p>
          <p className="text-xs text-surface-600">
            {generatedAt ? new Date(generatedAt).toLocaleString() : '—'}
          </p>
        </div>
      </div>

      {students.length === 0 ? (
        <div className="text-center py-12 text-surface-400 text-sm">
          No students enrolled in this class.
        </div>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">
                Gradebook Items for {classConfig.course_id}: Attendance percentage over
                the full class window, On Track percentage over the weeks elapsed so far,
                WOC Ratio score, and Volunteer hours per student
                {finalsExcluded ? ' (finals week excluded)' : ''}.
              </caption>
              <thead className="bg-surface-50 border-b-2 border-surface-200">
                <tr>
                  <th scope="col" className="px-4 py-2 text-left text-xs font-semibold text-surface-600 uppercase tracking-wider">
                    Student
                  </th>
                  <th scope="col" className="px-4 py-2 text-left text-xs font-semibold text-surface-600 uppercase tracking-wider">
                    Role
                  </th>
                  <th scope="col" className="px-4 py-2 text-right text-xs font-semibold text-surface-600 uppercase tracking-wider">
                    Attendance %
                  </th>
                  <th scope="col" className="px-4 py-2 text-right text-xs font-semibold text-surface-600 uppercase tracking-wider">
                    On Track %
                  </th>
                  <th scope="col" className="px-4 py-2 text-right text-xs font-semibold text-surface-600 uppercase tracking-wider">
                    WOC Ratio
                  </th>
                  <th scope="col" className="px-4 py-2 text-right text-xs font-semibold text-surface-600 uppercase tracking-wider">
                    Volunteer Hours
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-100">
                {students.map(s => (
                  <tr key={s.userId} className={s.error ? 'bg-red-50' : ''}>
                    <th scope="row" className="px-4 py-2 font-medium text-surface-900 text-left">
                      {s.name}
                      {s.error && (
                        <span className="ml-2 text-[10px] text-red-600" title={s.error}>
                          (load error)
                        </span>
                      )}
                    </th>
                    <td className="px-4 py-2 text-surface-500 text-xs">{s.role}</td>
                    <td className="px-4 py-2 text-right tabular-nums">
                      {s.attendanceScore == null ? (
                        <span className="text-surface-400">—</span>
                      ) : (
                        <span className={scoreTone(s.attendanceScore)}>
                          {s.attendanceScore}%
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">
                      {s.onTrackScore == null ? (
                        <span className="text-surface-400">—</span>
                      ) : (
                        <>
                          <span className={scoreTone(s.onTrackScore)}>
                            {s.onTrackScore}%
                          </span>
                          <span className="block text-[10px] text-surface-400 leading-tight">
                            {s.onTrackWeeks} of {s.onTrackTotalWeeks} wks
                          </span>
                        </>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums">
                      {s.wocScore == null ? (
                        <span className="text-surface-400">—</span>
                      ) : (
                        <span className={scoreTone(s.wocScore)}>
                          {s.wocScore}%
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2 text-right tabular-nums text-surface-700">
                      {s.volunteerHours > 0 ? formatHours(s.volunteerHours) : <span className="text-surface-400">0h</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <p className="text-[11px] text-surface-500 mt-4 italic leading-relaxed">
            <strong className="not-italic font-semibold text-surface-600">Attendance %</strong> uses the same on-time score as the per-class report
            (factors in Late, Left Early, and No Show penalties; Left Early is waived once the
            week's required hours are met; weeks closed by an All Done are scored as 100% across
            every enrolled class), computed over the class window. Weeks that haven't
            happened yet score 0, so mid-term this can only reach 100% once the last week ends.
            <br />
            <strong className="not-italic font-semibold text-surface-600">On Track %</strong> is the same per-week score averaged over
            only the weeks elapsed so far (a week counts once it has ended, or sooner once the
            student has met its hours or received an All Done). A student who has been on
            track every week reads 100% on any day of the term; the “N of M wks” note shows
            how many weeks are counted. Once the class ends it matches Attendance %.
            <br />
            <strong className="not-italic font-semibold text-surface-600">WOC Ratio</strong> uses the standard scoring shown on the WOC Ratio page,
            applied to the class window.
            <br />
            <strong className="not-italic font-semibold text-surface-600">Volunteer Hours</strong> sums approved (approval_status = Approved) volunteer
            time-clock entries across the volunteer semester window
            {volWindowDiffers && volunteerWindow && (
              <>
                {' '}({formatDateLocal(volunteerWindow.start)} — {formatDateLocal(volunteerWindow.end)})
              </>
            )}
            {' '}— this is intentionally wider than the class window because volunteer
            hours are graded program-wide, matching the Volunteer Hours page.
            <br />
            A “—” means the metric was not applicable for that student over
            this window (e.g. no time entries).
          </p>
        </>
      )}
    </div>
  )
}

// CSV download for the GB Items report. RFC-4180 quoting: any cell containing
// a comma, quote, or newline gets wrapped in quotes with internal quotes
// doubled. Excel-friendly.
function exportGBToCsv(reportData) {
  const { classConfig, students, dateRange, volunteerWindow, generatedAt, asOfDate } = reportData
  const rows = [
    ['RICT CMMS — Gradebook Items'],
    ['Class', classConfig.course_id],
    ['Course Name', classConfig.course_name || ''],
    ['Semester', classConfig.semester || ''],
    ['Start Date', dateRange.start || ''],
    ['End Date', dateRange.end || ''],
    ['Finals Excluded', classConfig.finals_start ? 'Yes' : 'No'],
    ['Volunteer Hours Window', volunteerWindow ? `${volunteerWindow.start} to ${volunteerWindow.end}` : '(class window)'],
    ['On Track As Of', asOfDate || ''],
    ['Generated', generatedAt || ''],
    [],
    ['Student', 'Email', 'Role', 'Attendance %', 'On Track %', 'On Track Weeks Counted', 'Total Weeks', 'WOC Ratio %', 'Volunteer Hours'],
    ...students.map(s => [
      s.name,
      s.email || '',
      s.role || '',
      s.attendanceScore == null ? '' : s.attendanceScore,
      s.onTrackScore == null ? '' : s.onTrackScore,
      s.onTrackWeeks == null ? '' : s.onTrackWeeks,
      s.onTrackTotalWeeks == null ? '' : s.onTrackTotalWeeks,
      s.wocScore == null ? '' : s.wocScore,
      s.volunteerHours == null ? 0 : (Math.round(s.volunteerHours * 100) / 100),
    ])
  ]

  const csv = rows.map(row =>
    row.map(cell => {
      const str = cell == null ? '' : String(cell)
      return /[",\n\r]/.test(str)
        ? '"' + str.replace(/"/g, '""') + '"'
        : str
    }).join(',')
  ).join('\r\n')

  // Prepend BOM so Excel treats it as UTF-8 (avoids garbled non-ASCII names)
  const blob = new Blob(['\uFEFF' + csv], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `GB_Items_${classConfig.course_id}_${dateRange.start || 'unknown'}_to_${dateRange.end || 'unknown'}.csv`
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 100)
}

function TabBtn({ active, icon, label, onClick }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={active} className={`flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-lg text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
      active ? 'bg-brand-600 text-white shadow-sm' : 'bg-white text-surface-600 border border-surface-200 hover:bg-surface-50'
    }`}>{icon} {label}</button>
  )
}

function PunchStatusBadge({ status }) {
  const styles = { 'Punched In': 'bg-green-100 text-green-700', 'Punched Out': 'bg-blue-100 text-blue-700', 'No Show': 'bg-red-100 text-red-700', 'Complete': 'bg-blue-100 text-blue-700' }
  return <span className={`inline-flex px-2 py-0.5 rounded-full text-[11px] font-medium ${styles[status] || 'bg-surface-100 text-surface-600'}`}>{status}</span>
}

function AttBadge({ color, icon, label, title, srText }) {
  const styles = { green: 'bg-green-100 text-green-700', red: 'bg-red-100 text-red-700', amber: 'bg-amber-100 text-amber-700', purple: 'bg-purple-100 text-purple-700', emerald: 'bg-emerald-100 text-emerald-700', orange: 'bg-orange-100 text-orange-700', blue: 'bg-blue-100 text-blue-700', gray: 'bg-surface-200 text-surface-600' }
  return <span title={title || undefined} className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full text-[10px] font-semibold ${styles[color]}`}>{icon} {label}{srText ? <span className="sr-only"> ({srText})</span> : null}</span>
}

// Who closed the week, from an All Done marker's description:
//   badge swipe → "All Done — released by <name>"           → "Swiped by <name>"
//   Time Cards  → "All Done — marked by <name> on Time Cards[ · note]"
//                                                           → "Marked by <name> on Time Cards[ — note]"
function allDoneSourceText(entry) {
  const d = String(entry?.description || '').trim()
  let m = d.match(/^All Done — released by (.+)$/)
  if (m) return `Swiped by ${m[1].trim()}`
  m = d.match(/^All Done — marked by (.+?) on Time Cards(?: · (.+))?$/)
  if (m) return `Marked by ${m[1].trim()} on Time Cards${m[2] ? ` — ${m[2].trim()}` : ''}`
  return d ? d.replace(/^All Done — /, '') : 'All Done'
}
