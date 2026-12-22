import { useState, useMemo, useCallback, useEffect, useRef } from 'react'
import { useLocation } from 'react-router-dom'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
import {
  useLabSignupData, useLabSignupActions, useMySignups,
  useLabCalendar, useLabCalendarActions, useDailyRoster,
  useStudentsList, useInstructorSignup,
  formatDateKey, formatHour, getHourFromTime, getWeekStart,
  timeToMinutes, minutesToTimeStr, findOverlappingClosure,
  SIGNUP_LEAD_DAYS, parseSignupLeadDays,
} from '@/hooks/useLabSignup'
import { useDialogA11y } from '@/hooks/useDialogA11y'
import { prorationForWeek, prorateHours, useClosureOverlay, mondayKeyOf, buildClosureOverlay, weekSignupRequirement, fetchFinalsRequiredHours, DEFAULT_FINALS_REQUIRED_HOURS } from '@/lib/closureProration'
import ConfirmDialog from '@/components/ConfirmDialog'
import { supabase } from '@/lib/supabase'
import { mustData } from '@/lib/supabaseData'
import { LUNCH_OPTIONS, parseLunch, lunchOverlapsHour, formatLunchRange } from '@/lib/lunchTime'
import { subscribeWithReconnect } from '@/lib/supabaseRealtime'
import { fetchStudentWeek, mergeSignupBlocks, describeWeekStatus, describeSignupWindow, formatWeekLabel, formatHoursShort, formatDayShort, weekRangeOf } from '@/lib/weeklySignupStatus'
import toast from 'react-hot-toast'
import {
  Calendar, Clock, ChevronLeft, ChevronRight, Plus, X, Trash2,
  CheckCircle2, XCircle, Users, UserPlus, Printer, AlertTriangle,
  Info, CalendarDays, ClipboardList, Shield, Loader2, Ban, Mail, RotateCcw,
} from 'lucide-react'

/** 'YYYY-MM-DD' → 'Mon 8/24' (local parse — never toISOString on date-only strings) */
function formatShortDay(dateStr) {
  if (!dateStr) return ''
  const d = new Date(dateStr + 'T00:00:00')
  if (isNaN(d.getTime())) return dateStr
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  return `${names[d.getDay()]} ${d.getMonth() + 1}/${d.getDate()}`
}

/** 'HH:MM' (24-hour) → '2:00 PM' */
function formatClockLabel(timeStr) {
  const min = timeToMinutes(timeStr)
  if (min == null) return timeStr || ''
  const h = Math.floor(min / 60)
  const m = min % 60
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`
}

/**
 * Everything closed in a week, with the reason the instructor typed, for the
 * "Closed this week" list under each Weekly Sign Up grid. Closed days use the
 * day's Notes (only on CLOSED days — open-day notes stay instructor-only);
 * closure blocks use their own reason. Days never set up are skipped.
 */
function weekClosureItems(week) {
  const items = []
  for (const day of week?.days || []) {
    const when = formatShortDay(day.date)
    if (day.hasEntry && day.isClosed) {
      items.push({ key: `${day.date}_day`, when, time: 'All day', reason: (day.notes || '').trim() || 'Lab closed', keepsHours: !!day.keepRequiredHours })
    } else if (day.isOpen) {
      for (const b of day.closedBlocks || []) {
        items.push({
          key: `${day.date}_${b.start}`,
          when,
          time: `${formatClockLabel(b.start)} – ${formatClockLabel(b.end)}`,
          reason: (b.reason || '').trim() || 'Lab closed',
        })
      }
    }
  }
  return items
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB NAVIGATION
// ═══════════════════════════════════════════════════════════════════════════

const TABS = [
  { id: 'signup', label: 'Weekly Sign Up', icon: CalendarDays },
  { id: 'mysignups', label: 'My Signups', icon: ClipboardList },
]

const INSTRUCTOR_TABS = [
  { id: 'calendar', label: 'Lab Calendar', icon: Calendar },
  { id: 'roster', label: 'Daily Roster', icon: Users },
  { id: 'adminsignup', label: 'Admin Signup', icon: UserPlus },
]

// ═══════════════════════════════════════════════════════════════════════════
// MAIN PAGE
// ═══════════════════════════════════════════════════════════════════════════

export default function LabSignupPage() {
  const { profile } = useAuth()
  const { hasPerm } = usePermissions('Lab Signup')
  // Derive isInstructor from manage_others permission for backward compatibility
  const isInstructor = hasPerm('manage_others')
  const [activeTab, setActiveTab] = useState('signup')
  const tabs = isInstructor ? [...TABS, ...INSTRUCTOR_TABS] : TABS

  // Deep link from the Dashboard's "Short This Week" list: router state
  // { adminSignup: { email, name, classId, date, note, weekLabel } } opens the
  // Admin Signup tab with that student pre-selected. Router state (not the
  // URL) keeps the student's email out of the address bar and history.
  // Permissions load after first render, so wait for isInstructor; apply once.
  const location = useLocation()
  const adminPreset = location.state?.adminSignup || null
  const presetTabApplied = useRef(false)
  useEffect(() => {
    if (!adminPreset || !isInstructor || presetTabApplied.current) return
    presetTabApplied.current = true
    setActiveTab('adminsignup')
  }, [adminPreset, isInstructor])

  return (
    <div className="p-4 lg:p-6 max-w-[1400px] mx-auto">
      {/* Tabs */}
      <div className="flex gap-1 mb-6 overflow-x-auto pb-1">
        {tabs.map(tab => {
          const Icon = tab.icon
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              aria-pressed={activeTab === tab.id}
              className={`flex items-center gap-2 px-4 py-2.5 min-h-[44px] rounded-lg text-sm font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
                activeTab === tab.id
                  ? 'bg-brand-600 text-white shadow-sm'
                  : 'bg-white text-surface-600 hover:bg-surface-50 border border-surface-200'
              }`}
            >
              <Icon size={16} />
              {tab.label}
            </button>
          )
        })}
      </div>

      {/* Tab Panels */}
      {activeTab === 'signup' && <WeeklySignupTab />}
      {activeTab === 'mysignups' && <MySignupsTab />}
      {activeTab === 'calendar' && isInstructor && <LabCalendarTab />}
      {activeTab === 'roster' && isInstructor && <DailyRosterTab />}
      {activeTab === 'adminsignup' && isInstructor && <AdminSignupTab preset={adminPreset} />}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB 1: WEEKLY SIGN UP (Major rewrite with multi-class, real-time updates)
// ═══════════════════════════════════════════════════════════════════════════

function WeeklySignupTab() {
  const { profile } = useAuth()
  const { hasPerm } = usePermissions('Lab Signup')
  const isInstructor = hasPerm('manage_others')
  const [weekStart, setWeekStart] = useState(() => getWeekStart(new Date()))

  // Load lab signup settings from DB
  const [labSettings, setLabSettings] = useState({ visibleDays: [1, 2, 3, 4], weeksToDisplay: 4, leadDays: SIGNUP_LEAD_DAYS })
  const [settingsLoaded, setSettingsLoaded] = useState(false)

  useEffect(() => {
    async function loadSettings() {
      const { data, error } = await supabase
        .from('settings')
        .select('setting_key, setting_value')
        .in('setting_key', ['lab_visible_days', 'lab_weeks_to_display', 'lab_signup_lead_days'])
      if (error) console.warn('[LabSignup] settings load failed, using defaults:', error.message)

      if (data) {
        const map = {}
        data.forEach(s => { map[s.setting_key] = s.setting_value })

        const days = map.lab_visible_days
          ? map.lab_visible_days.split(',').map(d => parseInt(d.trim())).filter(d => !isNaN(d))
          : [1, 2, 3, 4]
        const weeks = map.lab_weeks_to_display
          ? parseInt(map.lab_weeks_to_display) || 4
          : 4

        setLabSettings({ visibleDays: days, weeksToDisplay: weeks, leadDays: parseSignupLeadDays(map.lab_signup_lead_days) })
      }
      setSettingsLoaded(true)
    }
    loadSettings()
  }, [])

  // selections: { [classId]: [slotKey, ...] }  — tracks all selected slots per class
  const [selections, setSelections] = useState({})
  // cancellations: [signupId, ...]  — existing signups the user wants to cancel
  const [cancellations, setCancellations] = useState([])
  // Active class the user is currently assigning to
  const [activeClassId, setActiveClassId] = useState('')
  // Post-deadline reason modal
  const [reasonModal, setReasonModal] = useState(null) // { weekIdx, weekStart, deadlinePassed }
  const [reason, setReason] = useState('')
  // Instructor slot detail modal
  const [slotDetail, setSlotDetail] = useState(null) // { date, hour, students: [], loading }
  // a11y: dialog refs for the two modals owned by this tab (focus trap / Escape / focus restore)
  const reasonDialogRef = useDialogA11y(!!reasonModal, () => { setReasonModal(null); setReason('') })
  const slotDialogRef = useDialogA11y(!!slotDetail, () => setSlotDetail(null))
  // Make-up shortfall warning before submit: { weekIdx, lines: [string] }
  const [makeupWarn, setMakeupWarn] = useState(null)

  const openSlotDetail = useCallback(async (dateKey, hour, slot) => {
    const dt = new Date(dateKey + 'T12:00:00')
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    const label = `${dayNames[dt.getDay()]}, ${dt.getMonth() + 1}/${dt.getDate()} — ${formatHour(hour)}${slot.isAfterHours ? ' (after lab hours)' : ''}`
    setSlotDetail({ label, maxStudents: slot.maxStudents, currentSignups: slot.currentSignups, students: [], loading: true })

    try {
      const startTime = `${String(hour).padStart(2, '0')}:00:00`
      const targetDate = new Date(dateKey + 'T00:00:00Z').toISOString()
      const data = mustData(await supabase
        .from('lab_signup')
        .select('signup_id, user_name, user_email, class_id, status')
        .eq('date', targetDate)
        .eq('start_time', startTime)
        .neq('status', 'Cancelled')
        .order('user_name'), 'lab_signup')

      // Look up class names
      const classIds = [...new Set((data || []).map(s => s.class_id).filter(Boolean))]
      let classNames = {}
      if (classIds.length > 0) {
        const classData = mustData(await supabase
          .from('classes')
          .select('course_id, course_name')
          .in('course_id', classIds), 'classes.select')
        ;(classData || []).forEach(c => { classNames[c.course_id] = c.course_name || '' })
      }

      setSlotDetail(prev => ({
        ...prev,
        loading: false,
        error: null,
        students: (data || []).map(s => ({
          name: s.user_name,
          email: s.user_email,
          classId: s.class_id || '',
          className: classNames[s.class_id] || '',
        }))
      }))
    } catch (err) {
      console.error('Slot detail fetch error:', err)
      setSlotDetail(prev => ({ ...prev, loading: false, error: 'Could not load this slot. Please try again.' }))
    }
  }, [])

  const { weeks, hours, slots, classes, makeup, loading, refresh } = useLabSignupData(
    settingsLoaded ? weekStart.toISOString() : null, labSettings.weeksToDisplay, labSettings.visibleDays, labSettings.leadDays
  )
  const { signUpBatchMultiClass, cancelSignup, submitPostDeadlineRequest, saving } = useLabSignupActions()

  // Auto-select first class
  useEffect(() => {
    if (classes.length > 0 && !activeClassId) setActiveClassId(classes[0].courseId)
  }, [classes])

  // Build courseId → courseName map for cell display
  const classNameMap = useMemo(() => {
    const map = {}
    classes.forEach(c => { map[c.courseId] = c.courseName || '' })
    return map
  }, [classes])

  const prevWeek = () => {
    const d = new Date(weekStart)
    d.setDate(d.getDate() - 7)
    setWeekStart(d)
    setSelections({})
    setCancellations([])
  }
  const nextWeek = () => {
    const d = new Date(weekStart)
    d.setDate(d.getDate() + 7)
    setWeekStart(d)
    setSelections({})
    setCancellations([])
  }

  // ── Selection helpers ──

  // All selected slot keys flattened across all classes
  const allSelectedKeys = useMemo(() => {
    const keys = new Set()
    Object.values(selections).forEach(arr => arr.forEach(k => keys.add(k)))
    return keys
  }, [selections])

  // Which class owns a given selected slot
  const classForSlot = useCallback((slotKey) => {
    for (const [cid, arr] of Object.entries(selections)) {
      if (arr.includes(slotKey)) return cid
    }
    return null
  }, [selections])

  // Toggle a slot for the active class
  const toggleSlot = (key) => {
    // Check if this key is already selected by any class
    const owningClass = classForSlot(key)
    if (owningClass) {
      // Deselect it
      setSelections(prev => ({
        ...prev,
        [owningClass]: (prev[owningClass] || []).filter(k => k !== key),
      }))
      return
    }

    if (!activeClassId && !isInstructor) {
      toast.error('Select a class first')
      return
    }

    const cid = isInstructor ? '__instructor__' : activeClassId
    setSelections(prev => ({
      ...prev,
      [cid]: [...(prev[cid] || []), key],
    }))
  }

  // Toggle cancellation of an existing signup
  const toggleCancel = (signupId) => {
    setCancellations(prev =>
      prev.includes(signupId) ? prev.filter(id => id !== signupId) : [...prev, signupId]
    )
  }

  // ── Per-week progress computation ──

  // Get confirmed signups for current user in a given week for a given class
  const getExistingWeekSignups = useCallback((weekIdx, courseId) => {
    const week = weeks[weekIdx]
    if (!week) return 0
    let count = 0
    week.days.forEach(day => {
      hours.forEach(hour => {
        const key = `${day.date}_${hour}`
        const slot = slots[key]
        if (slot?.mySignupId && slot.myClassId === courseId) {
          // Only count if not in cancellations
          if (!cancellations.includes(slot.mySignupId)) {
            count++
          }
        }
      })
    })
    return count
  }, [weeks, hours, slots, cancellations])

  // Get newly selected slots for a given week + class
  const getNewWeekSelections = useCallback((weekIdx, courseId) => {
    const week = weeks[weekIdx]
    if (!week) return 0
    const classSelections = selections[courseId] || []
    let count = 0
    classSelections.forEach(sel => {
      const selDate = sel.split('_')[0]
      if (week.days.some(d => d.date === selDate)) count++
    })
    return count
  }, [weeks, selections])

  // Total progress for a class in a given week = existing (minus cancellations) + new selections
  const getWeekProgress = useCallback((weekIdx, courseId) => {
    return getExistingWeekSignups(weekIdx, courseId) + getNewWeekSelections(weekIdx, courseId)
  }, [getExistingWeekSignups, getNewWeekSelections])

  // ── Make-up hours (approved absence / late-submission requests → this week's requirement) ──
  // For a week, per class with make-up hours owed: which selections/signups on
  // the first two open lab days count as make-up, and whether the owed hours
  // are covered. Returns:
  //   { [courseId]: { hours, windowDays, covered, shortfall, tags: { slotKey: requestId } } }
  const getWeekMakeupStatus = useCallback((weekIdx) => {
    const week = weeks[weekIdx]
    const weekMu = week ? makeup?.[week.weekStart] : null
    if (!week || !weekMu) return {}
    const result = {}
    for (const [cid, mu] of Object.entries(weekMu)) {
      const windowSet = new Set(mu.windowDays || [])
      const needed = Math.ceil(mu.hours) // one slot = one hour
      let covered = 0
      // 1. Existing make-up signups (not being cancelled) count first
      week.days.forEach(day => {
        hours.forEach(hour => {
          const slot = slots[`${day.date}_${hour}`]
          if (slot?.mySignupId && slot.myClassId === cid && slot.myIsMakeup && !cancellations.includes(slot.mySignupId)) covered++
        })
      })
      // 2. Then new selections on the window days, in time order, until covered
      const reqId = mu.requests?.[0]?.requestId || ''
      const tags = {}
      const newSel = (selections[cid] || [])
        .filter(k => windowSet.has(k.split('_')[0]))
        .sort()
      for (const k of newSel) {
        if (covered >= needed) break
        tags[k] = reqId
        covered++
      }
      result[cid] = { hours: mu.hours, needed, windowDays: mu.windowDays || [], covered, shortfall: Math.max(0, needed - covered), tags, requests: mu.requests || [] }
    }
    return result
  }, [weeks, makeup, hours, slots, selections, cancellations])

  // Effective required hours for a class tile = base + make-up for that week
  const getWeekMakeupHours = useCallback((weekIdx, courseId) => {
    const week = weeks[weekIdx]
    return week ? (makeup?.[week.weekStart]?.[courseId]?.hours || 0) : 0
  }, [weeks, makeup])

  // ── Finals week flat requirement (settings: finals_required_hours) ──
  const [finalsHours, setFinalsHours] = useState(DEFAULT_FINALS_REQUIRED_HOURS)
  useEffect(() => { fetchFinalsRequiredHours().then(setFinalsHours) }, [])

  // ── Hours to BOOK this week (program policy) ──
  // Finals week → flat exam hours; finals starting mid-week → regular days
  // prorated + exam hours; otherwise required × (open / scheduled) for Closed
  // lab days. Computed from the week's own day data (already loaded for the
  // grid), so a day marked Closed on the Lab Calendar re-prorates on refresh.
  // Hours done at an off-site event (closed day that keeps full hours) are
  // left out here and shown as a note on the tile (req.eventLabel).
  // Make-up hours are added by the tile AFTER this.
  const getWeekRequirement = useCallback((weekIdx, cls) => {
    const week = weeks[weekIdx]
    if (!week) return null
    const closedDates = week.days.filter(d => d.hasEntry && d.isClosed).map(d => d.date)
    const keepHoursDates = week.days.filter(d => d.hasEntry && d.isClosed && d.keepRequiredHours).map(d => d.date)
    const signupHoursByDate = {}
    const reasons = {}
    week.days.forEach(d => {
      if (!d.isClosed || !d.keepRequiredHours) return
      if (d.signupHours != null) signupHoursByDate[d.date] = d.signupHours
      if (d.notes) reasons[d.date] = d.notes
    })
    // The signup grid anchors weeks on SUNDAY (week.weekStart); proration is
    // Monday-anchored app-wide, so use the Monday inside this grid week.
    const monday = new Date(week.weekStart + 'T00:00:00')
    if (monday.getDay() === 0) monday.setDate(monday.getDate() + 1)
    const overlay = buildClosureOverlay({ closedDates, keepHoursDates, signupHoursByDate, reasons, visibleDays: labSettings.visibleDays, finalsHours })
    return weekSignupRequirement(overlay, { baseHours: cls?.requiredHours, mondayKey: formatDateKey(monday), cls })
  }, [weeks, labSettings.visibleDays, finalsHours])

  // ── Get all week selections (new) across all classes for a specific week ──
  const getWeekAllNewSelections = useCallback((weekIdx) => {
    const week = weeks[weekIdx]
    if (!week) return {}
    const result = {}
    for (const [cid, arr] of Object.entries(selections)) {
      const weekSel = arr.filter(sel => {
        const selDate = sel.split('_')[0]
        return week.days.some(d => d.date === selDate)
      })
      if (weekSel.length > 0) result[cid] = weekSel
    }
    return result
  }, [weeks, selections])

  // ── Get cancellations for a specific week ──
  const getWeekCancellations = useCallback((weekIdx) => {
    const week = weeks[weekIdx]
    if (!week) return []
    const ids = []
    week.days.forEach(day => {
      hours.forEach(hour => {
        const key = `${day.date}_${hour}`
        const slot = slots[key]
        if (slot?.mySignupId && cancellations.includes(slot.mySignupId)) {
          ids.push(slot.mySignupId)
        }
      })
    })
    return ids
  }, [weeks, hours, slots, cancellations])

  // ── Count total pending changes for a week ──
  const getWeekChangeCount = useCallback((weekIdx) => {
    const newSel = getWeekAllNewSelections(weekIdx)
    const newCount = Object.values(newSel).reduce((sum, arr) => sum + arr.length, 0)
    const cancelCount = getWeekCancellations(weekIdx).length
    return newCount + cancelCount
  }, [getWeekAllNewSelections, getWeekCancellations])

  // ── Submit handler ──
  const handleSubmit = async (weekIdx) => {
    const week = weeks[weekIdx]
    if (!week) return

    const weekNewSelections = getWeekAllNewSelections(weekIdx)
    const weekCancelIds = getWeekCancellations(weekIdx)
    const hasNew = Object.values(weekNewSelections).some(arr => arr.length > 0)
    const hasCancels = weekCancelIds.length > 0

    if (!hasNew && !hasCancels) return

    // If deadline passed → go through approval flow
    if (week.deadlinePassed && !isInstructor) {
      setReasonModal({ weekIdx, weekStartDate: week.weekStart, deadlinePassed: true })
      return
    }

    // Make-up hours not fully scheduled on the first two lab days? Warn first.
    if (!isInstructor) {
      const mu = getWeekMakeupStatus(weekIdx)
      const lines = Object.entries(mu)
        .filter(([, v]) => v.shortfall > 0)
        .map(([cid, v]) => `${cid}: ${v.shortfall} of ${v.needed} make-up hour${v.needed === 1 ? '' : 's'} still need${v.shortfall === 1 ? 's' : ''} a slot on ${v.windowDays.map(d => formatShortDay(d)).join(' or ')}`)
      if (lines.length > 0) {
        setMakeupWarn({ weekIdx, lines })
        return
      }
    }

    // Normal flow — direct submit
    await executeSubmit(weekIdx)
  }

  const executeSubmit = async (weekIdx) => {
    const weekNewSelections = getWeekAllNewSelections(weekIdx)
    const weekCancelIds = getWeekCancellations(weekIdx)
    // Slots that satisfy an approved request's make-up → saved with is_makeup
    const makeupTags = isInstructor ? {} : Object.values(getWeekMakeupStatus(weekIdx))
      .reduce((acc, v) => Object.assign(acc, v.tags), {})

    // Process cancellations
    for (const id of weekCancelIds) {
      await cancelSignup(id)
    }

    // Process new signups
    if (Object.values(weekNewSelections).some(arr => arr.length > 0)) {
      const result = await signUpBatchMultiClass(weekNewSelections, makeupTags)
      if (!result.success) {
        // An hour in the batch was already booked (another tab, a double tap):
        // nothing was saved. Reload so the grid shows what is really held —
        // the hour that clashed turns into an existing sign-up and drops out
        // of the pending selection on the next save.
        if (result.duplicate) refresh()
        return
      }
    }

    // Clear selections for this week
    const week = weeks[weekIdx]
    setSelections(prev => {
      const next = { ...prev }
      for (const [cid, arr] of Object.entries(next)) {
        next[cid] = arr.filter(sel => {
          const selDate = sel.split('_')[0]
          return !week.days.some(d => d.date === selDate)
        })
        if (next[cid].length === 0) delete next[cid]
      }
      return next
    })
    setCancellations(prev => prev.filter(id => !weekCancelIds.includes(id)))
    refresh()
  }

  const handlePostDeadlineSubmit = async () => {
    if (!reasonModal || !reason.trim()) {
      toast.error('Please provide a reason for the change')
      return
    }

    const { weekIdx, weekStartDate } = reasonModal
    const weekNewSelections = getWeekAllNewSelections(weekIdx)
    const weekCancelIds = getWeekCancellations(weekIdx)
    const week = weeks[weekIdx]
    // Make-up tags per class (slot → ABS request id) ride along on the request
    const weekMuStatusForSubmit = getWeekMakeupStatus(weekIdx)

    // Build current and requested slots per class
    // Gather existing signups by class for this week
    const existingByClass = {}
    week.days.forEach(day => {
      hours.forEach(hour => {
        const key = `${day.date}_${hour}`
        const slot = slots[key]
        if (slot?.mySignupId && slot.myClassId) {
          if (!existingByClass[slot.myClassId]) existingByClass[slot.myClassId] = []
          existingByClass[slot.myClassId].push(key)
        }
      })
    })

    // Get all affected classes (classes with new selections or cancellations)
    const affectedClasses = new Set([
      ...Object.keys(weekNewSelections),
      ...Object.keys(existingByClass).filter(cid => {
        // Check if any signup for this class is being cancelled
        return week.days.some(day =>
          hours.some(hour => {
            const key = `${day.date}_${hour}`
            const slot = slots[key]
            return slot?.mySignupId && slot.myClassId === cid && weekCancelIds.includes(slot.mySignupId)
          })
        )
      }),
    ])

    // Submit one request per affected class
    for (const classId of affectedClasses) {
      const currentSlots = (existingByClass[classId] || []).filter(key => {
        const slot = slots[key]
        return slot?.mySignupId && !weekCancelIds.includes(slot.mySignupId)
      })

      const requestedSlots = [
        ...currentSlots,
        ...(weekNewSelections[classId] || []),
      ]

      await submitPostDeadlineRequest(
        classId,
        weekStartDate,
        existingByClass[classId] || [],
        requestedSlots,
        reason.trim(),
        weekMuStatusForSubmit[classId]?.tags || {}
      )
    }

    // Clear state
    const weekToClean = weeks[weekIdx]
    setSelections(prev => {
      const next = { ...prev }
      for (const [cid, arr] of Object.entries(next)) {
        next[cid] = arr.filter(sel => {
          const selDate = sel.split('_')[0]
          return !weekToClean.days.some(d => d.date === selDate)
        })
        if (next[cid].length === 0) delete next[cid]
      }
      return next
    })
    setCancellations(prev => prev.filter(id => !weekCancelIds.includes(id)))
    setReasonModal(null)
    setReason('')
    refresh()
  }

  // ── Loading ──
  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 size={24} className="animate-spin text-brand-600" aria-hidden="true" />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* Week Navigation */}
      <div className="bg-white rounded-xl border border-surface-200 p-4">
        <div className="flex items-center justify-center gap-4">
          <button type="button" onClick={prevWeek} aria-label="Previous weeks" className="p-2 rounded-lg hover:bg-surface-100 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center">
            <ChevronLeft size={20} aria-hidden="true" />
          </button>
          <span className="text-sm font-semibold text-surface-900 min-w-[200px] text-center" role="status" aria-live="polite">
            {weeks.length > 0 ? `${weeks[0].weekTitle} — ${weeks[weeks.length - 1].weekTitle}` : 'Loading...'}
          </span>
          <button type="button" onClick={nextWeek} aria-label="Next weeks" className="p-2 rounded-lg hover:bg-surface-100 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center">
            <ChevronRight size={20} aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Weeks */}
      {weeks.map((week, wIdx) => {
        const changeCount = getWeekChangeCount(wIdx)
        // Make-up status for this week (computed once per week, not per cell)
        const weekMuStatus = (!isInstructor && makeup?.[week.weekStart]) ? getWeekMakeupStatus(wIdx) : null
        return (
          <div key={week.weekStart} className="bg-white rounded-xl border border-surface-200 overflow-hidden">
            {/* Week Header */}
            <div className="px-4 py-3 bg-surface-50 border-b border-surface-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-surface-900">{week.weekTitle}</h3>
              <div className="flex items-center gap-2">
                {week.deadlinePassed && !isInstructor && (
                  <span className="text-xs text-amber-700 bg-amber-50 px-2 py-1 rounded-md flex items-center gap-1">
                    <AlertTriangle size={12} aria-hidden="true" /> Deadline Passed — Changes Require Approval
                  </span>
                )}
              </div>
            </div>

            {/* Class Tiles (Students / Work Study) */}
            {!isInstructor && classes.length > 0 && (
              <div className="px-4 py-3 border-b border-surface-100">
                <div className="flex gap-2 overflow-x-auto">
                  {classes.filter(cls => {
                    // Hide a class from weeks that fall entirely AFTER it has
                    // ended (end_date / finals_end). Weeks BEFORE start_date
                    // stay visible so the lab_signup_lead_days early window works.
                    const lastDay = [cls.endDate, cls.finalsEnd].filter(Boolean).sort().pop()
                    const firstGridDay = week.days?.[0]?.date
                    return !(lastDay && firstGridDay && firstGridDay > lastDay)
                  }).map(cls => {
                    const progress = getWeekProgress(wIdx, cls.courseId)
                    const muHours = getWeekMakeupHours(wIdx, cls.courseId)
                    // Finals / closure rules first, then add make-up
                    const req = getWeekRequirement(wIdx, cls)
                    const isFinals = !!req?.isFinals
                    const closure = req?.closure
                    const baseRequired = req?.hours ?? cls.requiredHours
                    const required = baseRequired + muHours
                    const eventLabel = req?.eventLabel || ''
                    const closureLabel = eventLabel ? '' : (req?.closureLabel || '')
                    const isActive = activeClassId === cls.courseId
                    const isComplete = required > 0 && progress >= required
                    const muStatus = muHours > 0 ? weekMuStatus?.[cls.courseId] : null
                    const muLabel = muHours > 0
                      ? ` Includes ${muHours} make-up hour${muHours === 1 ? '' : 's'} from an approved absence or late-submission request — schedule on ${(muStatus?.windowDays || []).map(d => formatShortDay(d)).join(' or ')}.`
                      : ''
                    const clLabel = eventLabel
                      ? ` To book in Lab Sign Up, ${eventLabel}.`
                      : req?.finalsSplit
                      ? ` Finals start mid-week: ${closureLabel} prorated plus ${req.examHours} exam hour${req.examHours === 1 ? '' : 's'}.`
                      : isFinals
                        ? ` Finals week: ${finalsHours} hour${finalsHours === 1 ? '' : 's'} required for the exam.`
                        : closureLabel
                        ? ` Adjusted for closures: ${closureLabel} (${Math.round(closure.factor * 100)}% of ${cls.requiredHours} hours).`
                        : ''

                    return (
                      <button
                        key={cls.courseId}
                        onClick={() => setActiveClassId(cls.courseId)}
                        aria-pressed={isActive}
                        aria-label={`${cls.courseId} ${cls.courseName}: ${progress} of ${required} hours.${clLabel}${muLabel}`}
                        title={(clLabel + muLabel).trim() || undefined}
                        className={`flex flex-col items-start gap-0.5 px-3 py-2.5 min-h-[44px] rounded-lg text-left border-2 transition-all min-w-[140px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
                          isActive
                            ? 'border-brand-500 bg-brand-50 shadow-sm'
                            : 'border-surface-200 hover:border-surface-300 hover:bg-surface-50'
                        }`}
                      >
                        {/* Course ID — primary */}
                        <span className={`text-sm font-bold ${isActive ? 'text-brand-700' : 'text-surface-900'}`}>
                          {cls.courseId}
                        </span>
                        {/* Course Name — secondary */}
                        <span className={`text-[10px] leading-tight ${isActive ? 'text-brand-500' : 'text-surface-400'}`}>
                          {cls.courseName}
                        </span>
                        {/* Progress bar */}
                        {required > 0 && (
                          <div className="w-full mt-1.5 flex items-center gap-2">
                            <div className="flex-1 h-1.5 bg-surface-100 rounded-full overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-300 ${
                                  isComplete ? 'bg-emerald-500' : 'bg-brand-500'
                                }`}
                                style={{ width: `${Math.min(100, (progress / required) * 100)}%` }}
                              />
                            </div>
                            <span className={`text-[10px] font-bold tabular-nums ${
                              isComplete ? 'text-emerald-600' : isActive ? 'text-brand-600' : 'text-surface-500'
                            }`}>
                              {progress}/{required}
                            </span>
                          </div>
                        )}
                        {/* Finals badge (flat exam requirement this week) */}
                        {isFinals && (
                          <span
                            className="mt-1 inline-flex items-center gap-1 text-[9px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800"
                            aria-hidden="true"
                          >
                            <ClipboardList size={9} aria-hidden="true" /> Finals{req?.finalsSplit ? ` · +${req.examHours}h` : ` · ${finalsHours}h`}
                          </span>
                        )}
                        {/* Closure badge (closed lab days reduced this week's requirement) */}
                        {closureLabel && (
                          <span
                            className="mt-1 inline-flex items-center gap-1 text-[9px] font-semibold px-1.5 py-0.5 rounded bg-sky-100 text-sky-800"
                            aria-hidden="true"
                          >
                            <Ban size={9} aria-hidden="true" /> {closure.open}/{closure.scheduled} days
                          </span>
                        )}
                        {/* Off-site event note: hours owed this week that aren't booked here */}
                        {eventLabel && (
                          <span className="mt-1 text-[11px] font-semibold leading-snug text-surface-700 max-w-[14rem] whitespace-normal" aria-hidden="true">
                            {eventLabel.charAt(0).toUpperCase() + eventLabel.slice(1)}
                          </span>
                        )}
                        {/* Make-up badge (approved request hours added to this week) */}
                        {muHours > 0 && (
                          <span
                            className={`mt-1 inline-flex items-center gap-1 text-[9px] font-semibold px-1.5 py-0.5 rounded ${
                              muStatus && muStatus.shortfall === 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-violet-100 text-violet-700'
                            }`}
                            aria-hidden="true"
                          >
                            <RotateCcw size={9} aria-hidden="true" /> +{muHours} make-up{muStatus ? ` · ${muStatus.covered}/${muStatus.needed}` : ''}
                          </span>
                        )}
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Grid */}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-surface-50">
                    <th scope="col" className="px-3 py-2 text-left text-surface-500 font-medium w-20">Time</th>
                    {week.days.map(day => (
                      <th scope="col" key={day.date} className="px-2 py-2 text-center font-medium text-surface-500 align-top">
                        <div>{day.dayShort}</div>
                        <div className="text-surface-900 text-sm">{day.dayNum}</div>
                        {/* Closed day — show the reason (the day's Notes) to everyone */}
                        {day.hasEntry && day.isClosed && (
                          <div className="mt-1 flex flex-col items-center gap-0.5">
                            <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[9px] font-bold uppercase leading-none">
                              <Ban size={9} aria-hidden="true" /> Closed
                            </span>
                            {day.notes && (
                              <span className="text-[10px] font-semibold text-red-700 leading-tight break-words max-w-[9rem]">{day.notes}</span>
                            )}
                          </div>
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {hours.map(hour => (
                    <tr key={hour} className="border-t border-surface-100">
                      <td className="px-3 py-1.5 text-surface-500 font-medium whitespace-nowrap">
                        {formatHour(hour)}
                      </td>
                      {week.days.map(day => {
                        const key = `${day.date}_${hour}`
                        const slot = slots[key]
                        if (!slot) return <td key={key} className="px-2 py-1.5" />

                        const isLunch = slot.isLunch
                        // Half-hour lunch (e.g. 11:30–12:30): only part of this
                        // hour is lunch, so only that part is shaded.
                        const lunchPartial = isLunch ? slot.lunchPartial : null
                        let splitLunch = false
                        const isMine = !!slot.mySignupId
                        // An instructor booked this hour outside lab hours (Admin
                        // Sign Up). Shown so the student / instructors can see it;
                        // never selectable for new sign-ups (canSelect uses isOpen).
                        const afterHoursBooked = !!slot.isAfterHours && (isMine || (isInstructor && slot.currentSignups > 0))
                        const cellOpen = slot.isOpen || afterHoursBooked
                        const isMarkedCancel = isMine && cancellations.includes(slot.mySignupId)
                        const owningClass = classForSlot(key)
                        const isSelected = !!owningClass
                        // Make-up tagging: existing make-up signup, or a new selection that covers owed hours
                        const isMakeupSlot = (isMine && slot.myIsMakeup) ||
                          (isSelected && !!weekMuStatus?.[owningClass]?.tags?.[key])

                        // Lunch slots are now selectable — removed isLunch blocks
                        const canSelect = slot.isOpen && !slot.isFull && !isMine && !isSelected
                        const canSelectPostDeadline = slot.isOpen && !slot.isFull && !isMine && !isSelected &&
                          slot.deadlinePassed && !isInstructor
                        const canToggleCancel = isMine

                        // Build cell styles
                        let cellClass = 'w-full h-11 rounded text-[10px] font-bold transition-all relative flex flex-col items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 '
                        let cellContent = null

                        // Helper: render course ID + name
                        const courseLabel = (cid) => {
                          const name = classNameMap[cid]
                          return name ? (
                            <><span className="leading-tight">{cid}</span><span className="font-normal text-[8px] leading-tight opacity-75 truncate max-w-full">{name}</span></>
                          ) : cid
                        }

                        // Helper: lunch badge overlay. For a half-hour lunch it sits in
                        // the half that is lunch (bottom of 11 AM, top of 12 PM for 11:30)
                        // and says when lunch starts / ends.
                        const lunchBadge = isLunch ? (
                          <span className={`absolute ${lunchPartial?.part === 'bottom' ? 'bottom-0.5' : 'top-0.5'} right-0.5 text-[6px] font-bold bg-orange-400 text-white px-1 rounded leading-tight`}>
                            {lunchPartial ? lunchPartial.label : 'LUNCH'}
                          </span>
                        ) : null
                        // Helper: make-up badge overlay (top-left so it doesn't collide with LUNCH)
                        // Helper: after-hours badge overlay (top-right; lunch and after-hours never overlap)
                        const afterHoursBadge = afterHoursBooked ? (
                          <span className="absolute top-0.5 right-0.5 text-[6px] font-bold bg-indigo-600 text-white px-1 rounded leading-tight">AFTER HRS</span>
                        ) : null
                        const makeupBadge = isMakeupSlot ? (
                          <span className="absolute top-0.5 left-0.5 text-[6px] font-bold bg-violet-500 text-white px-1 rounded leading-tight">MU</span>
                        ) : null

                        if (!cellOpen) {
                          // Distinguish a within-day closure (e.g. faculty meeting
                          // 2-3pm) from the day being closed entirely. Both render
                          // non-interactive, but the closure case shows the reason.
                          if (slot.isHourClosed) {
                            cellClass += 'bg-red-50 text-red-600 cursor-default border border-red-200'
                            cellContent = (
                              <>
                                <span className="inline-flex items-center gap-0.5 leading-none">
                                  <Ban size={10} aria-hidden="true" />
                                  <span className="text-[8px] font-semibold uppercase">Closed</span>
                                </span>
                                {slot.closureReason && (
                                  <span className="text-[8px] font-medium normal-case leading-tight truncate max-w-full px-1 text-red-700">{slot.closureReason}</span>
                                )}
                              </>
                            )
                          } else {
                            cellClass += 'bg-red-50 text-red-300 cursor-default'
                            cellContent = '—'
                          }
                        } else if (isMarkedCancel) {
                          cellClass += 'bg-red-100 border-2 border-red-400 text-red-500 cursor-pointer line-through'
                          cellContent = slot.myClassId ? courseLabel(slot.myClassId) : 'X'
                        } else if (isMine) {
                          cellClass += 'bg-amber-100 border-2 border-amber-400 text-amber-800 cursor-pointer hover:bg-amber-200'
                          cellContent = slot.myClassId ? courseLabel(slot.myClassId) : '✓'
                        } else if (isSelected) {
                          cellClass += 'bg-brand-600 text-white cursor-pointer shadow-sm hover:bg-brand-700'
                          cellContent = owningClass === '__instructor__' ? '✓' : courseLabel(owningClass)
                        } else if (afterHoursBooked) {
                          // Instructor view of someone else's after-hours booking
                          cellClass += 'bg-indigo-50 border border-indigo-300 text-indigo-700 cursor-pointer hover:bg-indigo-100'
                          cellContent = <><span>{slot.currentSignups}</span><span className="font-normal text-[7px] opacity-70">booked</span></>
                        } else if (slot.isFull) {
                          cellClass += 'bg-red-50 text-red-400 cursor-default'
                          cellContent = 'FULL'
                        } else if (isLunch && lunchPartial) {
                          // Available slot that is only partly lunch (half-hour lunch):
                          // green for the lab part, orange for the lunch part, so two
                          // half-shaded cells read as ONE lunch hour, not two.
                          splitLunch = true
                          const lunchOnBottom = lunchPartial.part === 'bottom'
                          const openTop = lunchOnBottom ? 0 : lunchPartial.heightPct
                          const openHeight = 100 - lunchPartial.heightPct
                          cellClass += 'bg-emerald-50 border border-emerald-200 text-emerald-700 cursor-pointer hover:bg-emerald-100 overflow-hidden'
                          cellContent = (
                            <>
                              <span
                                aria-hidden="true"
                                className={`absolute inset-x-0 flex items-center justify-center bg-orange-100 text-orange-700 text-[7px] font-bold tracking-wide pointer-events-none border-dashed border-orange-300 ${lunchOnBottom ? 'border-t' : 'border-b'}`}
                                style={{ top: `${lunchPartial.topPct}%`, height: `${lunchPartial.heightPct}%` }}
                              >
                                {lunchPartial.label}
                              </span>
                              <span
                                className="absolute inset-x-0 flex items-center justify-center leading-none pointer-events-none"
                                style={{ top: `${openTop}%`, height: `${openHeight}%` }}
                              >
                                {slot.availableSpots > 0 ? `${slot.availableSpots}/${slot.maxStudents}` : ''}
                              </span>
                            </>
                          )
                        } else if (isLunch) {
                          // Available lunch slot — distinct styling, still clickable
                          cellClass += 'bg-orange-50 border border-orange-200 text-orange-600 cursor-pointer hover:bg-orange-100'
                          cellContent = slot.availableSpots > 0 ? (
                            <><span>{slot.availableSpots}/{slot.maxStudents}</span><span className="font-normal text-[7px] opacity-70">LUNCH</span></>
                          ) : 'LUNCH'
                        } else if (slot.deadlinePassed && !isInstructor) {
                          cellClass += 'bg-amber-50 border border-dashed border-amber-300 text-amber-600 cursor-pointer hover:bg-amber-100'
                          cellContent = slot.availableSpots > 0 ? `${slot.availableSpots}/${slot.maxStudents}` : ''
                        } else {
                          cellClass += 'bg-emerald-50 border border-emerald-200 text-emerald-700 cursor-pointer hover:bg-emerald-100'
                          cellContent = slot.availableSpots > 0 ? `${slot.availableSpots}/${slot.maxStudents}` : ''
                        }

                        const handleClick = () => {
                          if (!cellOpen) return
                          // Instructor: open detail popup showing who's signed up
                          if (isInstructor) {
                            openSlotDetail(day.date, hour, slot)
                            return
                          }
                          if (isMine) {
                            if (canToggleCancel) toggleCancel(slot.mySignupId)
                            return
                          }
                          if (isSelected) {
                            toggleSlot(key)
                            return
                          }
                          if (slot.isFull) return
                          if (canSelect || canSelectPostDeadline) {
                            toggleSlot(key)
                          }
                        }

                        // Build accessible label that surfaces closure reason for screen readers
                        const titleText =
                          !cellOpen
                            ? (slot.isHourClosed
                                ? `Closed: ${slot.closureReason}`
                                : (day.hasEntry && day.isClosed && day.notes ? `Lab closed: ${day.notes}` : 'Lab closed'))
                          : isInstructor ? `${slot.currentSignups}/${slot.maxStudents} signed up${afterHoursBooked ? ' after lab hours' : ''} — click for details`
                          : isMarkedCancel ? 'Click to undo cancel'
                          : isMine && afterHoursBooked ? 'After lab hours, booked by your instructor — click to cancel'
                          : isMine && isLunch ? `Lunch ${slot.lunchRange || ''} — click to cancel`
                          : isMine ? `Click to cancel this signup${isMakeupSlot ? ' (make-up hour)' : ''}`
                          : isSelected ? `${owningClass}${isMakeupSlot ? ' make-up hour' : ''} — click to deselect`
                          : slot.isFull ? 'No spots available'
                          : isLunch ? `Lunch ${slot.lunchRange || ''} — ${slot.availableSpots} spot${slot.availableSpots !== 1 ? 's' : ''} (instructors on break)`
                          : `${slot.availableSpots} spot${slot.availableSpots !== 1 ? 's' : ''} open${slot.deadlinePassed && !isInstructor ? ' (requires approval)' : ''}`

                        return (
                          <td key={key} className="px-1 py-1">
                            <button
                              className={cellClass}
                              onClick={handleClick}
                              title={titleText}
                              aria-label={`${day.dayName} ${formatHour(hour)} — ${titleText}`}
                              disabled={!cellOpen}
                            >
                              {!splitLunch && lunchBadge}
                              {afterHoursBadge}
                              {makeupBadge}
                              {cellContent}
                            </button>
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Closed this week — every closure with its reason, readable on
                phones, by screen readers and in print (tooltips are not) */}
            {(() => {
              const closedItems = weekClosureItems(week)
              if (closedItems.length === 0) return null
              const headingId = `closed-week-${week.weekStart}`
              return (
                <section aria-labelledby={headingId} className="px-4 py-3 border-t border-surface-200 bg-red-50/40">
                  <h4 id={headingId} className="text-xs font-semibold text-red-800 flex items-center gap-1.5 mb-1.5">
                    <Ban size={12} aria-hidden="true" /> Lab closed this week
                  </h4>
                  <ul className="space-y-1">
                    {closedItems.map(it => (
                      <li key={it.key} className="text-xs text-surface-700 flex flex-wrap gap-x-2">
                        <span className="font-semibold text-surface-900">{it.when}</span>
                        <span className="text-surface-500">{it.time}</span>
                        <span className="text-red-800">{it.reason}</span>
                        {it.keepsHours && (
                          <span className="font-semibold text-surface-900">Your required hours are not reduced for this day.</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )
            })()}

            {/* Action Bar — shows when there are pending changes */}
            {changeCount > 0 && (
              <div className="px-4 py-3 border-t border-surface-200 bg-brand-50">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  {/* Summary of changes */}
                  <div className="flex flex-wrap gap-2 text-xs">
                    {/* New selections by class */}
                    {Object.entries(getWeekAllNewSelections(wIdx)).map(([cid, arr]) => (
                      <span key={cid} className="inline-flex items-center gap-1 px-2 py-1 bg-brand-100 text-brand-700 rounded-md">
                        <Plus size={10} aria-hidden="true" /> {arr.length} new for <strong>{cid === '__instructor__' ? 'Override' : cid}</strong>
                      </span>
                    ))}
                    {/* Cancellations */}
                    {getWeekCancellations(wIdx).length > 0 && (
                      <span className="inline-flex items-center gap-1 px-2 py-1 bg-red-100 text-red-700 rounded-md">
                        <Trash2 size={10} aria-hidden="true" /> {getWeekCancellations(wIdx).length} to cancel
                      </span>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => {
                        // Clear only this week's changes
                        const week2 = weeks[wIdx]
                        setSelections(prev => {
                          const next = { ...prev }
                          for (const [cid, arr] of Object.entries(next)) {
                            next[cid] = arr.filter(sel => {
                              const selDate = sel.split('_')[0]
                              return !week2.days.some(d => d.date === selDate)
                            })
                            if (next[cid].length === 0) delete next[cid]
                          }
                          return next
                        })
                        setCancellations(prev => {
                          const weekCancelIds = getWeekCancellations(wIdx)
                          return prev.filter(id => !weekCancelIds.includes(id))
                        })
                      }}
                      className="px-3 py-2 text-xs font-medium text-surface-600 bg-white border border-surface-200 rounded-lg hover:bg-surface-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
                    >
                      Clear Changes
                    </button>
                    <button
                      onClick={() => handleSubmit(wIdx)}
                      disabled={saving}
                      className="px-4 py-2 bg-brand-600 text-white text-sm font-medium rounded-lg hover:bg-brand-700 disabled:opacity-50 flex items-center gap-2 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
                    >
                      {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : (
                        <>
                          {week.deadlinePassed && !isInstructor ? 'Submit for Approval' : 'Submit'}
                          <span className="bg-white/20 px-1.5 py-0.5 rounded text-[10px]">{changeCount}</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )
      })}

      {/* Make-up shortfall warning (not blocking — instructor still has the final say) */}
      {makeupWarn && (
        <ConfirmDialog
          open
          variant="primary"
          title="Make-up hours not fully scheduled"
          message={
            <div className="space-y-2">
              <p>Per program policy, make-up hours are completed on the first two lab days of the week.</p>
              <ul className="list-disc pl-5 space-y-1">
                {makeupWarn.lines.map(l => <li key={l}>{l}</li>)}
              </ul>
              <p>Submit anyway, or go back and add slots on those days?</p>
            </div>
          }
          confirmLabel="Submit anyway"
          cancelLabel="Go back"
          busy={saving}
          onConfirm={async () => { const idx = makeupWarn.weekIdx; setMakeupWarn(null); await executeSubmit(idx) }}
          onClose={() => setMakeupWarn(null)}
        />
      )}

      {/* Legend */}
      <div className="flex flex-wrap gap-4 justify-center text-xs text-surface-500 bg-white rounded-xl border border-surface-200 p-3">
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-4 rounded-sm bg-emerald-50 border border-emerald-200 flex items-center justify-center text-[8px] text-emerald-700 font-bold">20</span>
          Available (spots open)
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-4 rounded-sm bg-brand-600 flex items-center justify-center text-[7px] text-white font-bold">ID</span>
          Selected
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-4 rounded-sm bg-amber-100 border-2 border-amber-400 flex items-center justify-center text-[7px] text-amber-800 font-bold">ID</span>
          Your Signup
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-4 rounded-sm bg-violet-500 flex items-center justify-center text-[6px] text-white font-bold">MU</span>
          Make-up hour (approved request)
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-4 rounded-sm bg-red-100 border-2 border-red-400" />
          Marked to Cancel
        </span>
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-4 rounded-sm bg-red-50 border border-red-200" />
          Full / Closed
        </span>
        {!isInstructor && (
          <span className="flex items-center gap-1.5">
            <span className="w-4 h-4 rounded-sm bg-amber-50 border border-dashed border-amber-300" />
            Past Deadline (needs approval)
          </span>
        )}
      </div>

      {/* Post-Deadline Reason Modal */}
      {reasonModal && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4" onClick={() => { setReasonModal(null); setReason('') }}>
          <div ref={reasonDialogRef} role="dialog" aria-modal="true" aria-labelledby="ls-reason-title" className="bg-white rounded-xl w-full max-w-md shadow-xl" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-surface-200">
              <h3 id="ls-reason-title" className="text-base font-semibold text-surface-900">Change Request</h3>
              <p className="text-xs text-surface-500 mt-1">
                The Sunday midnight deadline has passed. Your changes will be sent to your instructor for approval.
              </p>
            </div>

            <div className="p-5">
              {/* Show summary of changes */}
              <div className="mb-4 space-y-1.5">
                {Object.entries(getWeekAllNewSelections(reasonModal.weekIdx)).map(([cid, arr]) => (
                  <div key={cid} className="flex items-center gap-2 text-xs">
                    <span className="w-2 h-2 bg-brand-500 rounded-full" />
                    <span className="text-surface-600">Adding <strong>{arr.length}</strong> slot{arr.length > 1 ? 's' : ''} for <strong>{cid}</strong></span>
                  </div>
                ))}
                {getWeekCancellations(reasonModal.weekIdx).length > 0 && (
                  <div className="flex items-center gap-2 text-xs">
                    <span className="w-2 h-2 bg-red-500 rounded-full" />
                    <span className="text-surface-600">Cancelling <strong>{getWeekCancellations(reasonModal.weekIdx).length}</strong> existing slot{getWeekCancellations(reasonModal.weekIdx).length > 1 ? 's' : ''}</span>
                  </div>
                )}
              </div>

              <label htmlFor="ls-reason" className="block text-sm font-medium text-surface-700 mb-1.5">
                Reason for change <span className="text-red-500" aria-hidden="true">*</span><span className="sr-only"> (required)</span>
              </label>
              <textarea
                id="ls-reason"
                required
                value={reason}
                onChange={e => setReason(e.target.value)}
                rows={3}
                placeholder="e.g., Missed the deadline, had a scheduling conflict..."
                className="w-full px-3 py-2.5 border border-surface-200 rounded-lg text-sm focus:ring-2 focus:ring-brand-500 focus:border-brand-500 resize-none"
                autoFocus
              />
            </div>

            <div className="px-5 py-3 border-t border-surface-200 flex justify-end gap-2">
              <button
                onClick={() => { setReasonModal(null); setReason('') }}
                className="px-4 py-2.5 text-sm font-medium text-surface-600 bg-surface-100 rounded-lg hover:bg-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
              >
                Cancel
              </button>
              <button
                onClick={handlePostDeadlineSubmit}
                disabled={saving || !reason.trim()}
                className="px-4 py-2.5 text-sm font-medium bg-brand-600 text-white rounded-lg hover:bg-brand-700 disabled:opacity-50 flex items-center gap-2 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
              >
                {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : 'Submit Request'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Instructor Slot Detail Modal */}
      {slotDetail && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={e => e.target === e.currentTarget && setSlotDetail(null)}>
          <div ref={slotDialogRef} role="dialog" aria-modal="true" aria-labelledby="ls-slot-title" className="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-4 border-b border-surface-200 flex items-center justify-between bg-brand-50">
              <div>
                <h3 id="ls-slot-title" className="text-sm font-bold text-surface-900">{slotDetail.label}</h3>
                <p className="text-xs text-surface-500 mt-0.5">
                  {slotDetail.currentSignups}/{slotDetail.maxStudents} signed up
                </p>
              </div>
              <button type="button" onClick={() => setSlotDetail(null)} aria-label="Close" className="p-1 hover:bg-surface-200 rounded-lg min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center">
                <X size={18} className="text-surface-400" aria-hidden="true" />
              </button>
            </div>

            <div className="max-h-80 overflow-y-auto">
              {slotDetail.loading ? (
                <div className="flex justify-center py-8">
                  <Loader2 size={20} className="animate-spin text-brand-600" aria-hidden="true" />
                </div>
              ) : slotDetail.error ? (
                <div role="alert" className="p-6 text-center text-red-700 text-sm">{slotDetail.error}</div>
              ) : slotDetail.students.length === 0 ? (
                <div className="p-6 text-center text-surface-400 text-sm">No signups for this slot</div>
              ) : (
                <div className="divide-y divide-surface-100">
                  {slotDetail.students.map((s, i) => (
                    <div key={i} className="px-5 py-3 flex items-center justify-between">
                      <div>
                        <div className="text-sm font-medium text-surface-900">{s.name}</div>
                        <div className="text-xs text-surface-400">{s.email}</div>
                      </div>
                      {s.classId && (
                        <div className="text-right">
                          <div className="text-xs font-bold text-brand-600">{s.classId}</div>
                          {s.className && <div className="text-[10px] text-surface-400">{s.className}</div>}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="px-5 py-3 border-t border-surface-100 bg-surface-50 text-right">
              <button
                onClick={() => setSlotDetail(null)}
                className="px-4 py-2 text-sm font-medium text-surface-600 bg-white border border-surface-200 rounded-lg hover:bg-surface-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
// ═══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
// TAB 2: MY SIGNUPS
// ═══════════════════════════════════════════════════════════════════════════

function MySignupsTab() {
  const { signups, loading, refresh } = useMySignups()
  const { cancelSignup, saving } = useLabSignupActions()
  const [classMap, setClassMap] = useState({})
  const [confirmCancelId, setConfirmCancelId] = useState(null)

  // Load class name map
  useEffect(() => {
    async function loadClasses() {
      const { data, error } = await supabase
        .from('classes')
        .select('course_id, course_name')
        .eq('status', 'Active')
      if (error) { console.warn('[LabSignup] class-name lookup failed (keeping last map):', error.message); return }
      const map = {}
      ;(data || []).forEach(c => { map[c.course_id] = c.course_name || '' })
      setClassMap(map)
    }
    loadClasses()
  }, [])

  // Cancel flow: button → ConfirmDialog (accessible, replaces window.confirm) → cancelSignup
  const handleCancel = (signupId) => setConfirmCancelId(signupId)
  const confirmCancel = async () => {
    const id = confirmCancelId
    setConfirmCancelId(null)
    if (!id) return
    const result = await cancelSignup(id)
    if (result.success) refresh()
  }

  if (loading) {
    return <div className="flex justify-center py-20" role="status" aria-label="Loading your signups"><Loader2 size={24} className="animate-spin text-brand-600" aria-hidden="true" /></div>
  }

  return (
    <div className="bg-white rounded-xl border border-surface-200 overflow-hidden">
      <ConfirmDialog
        open={!!confirmCancelId}
        title="Cancel this signup?"
        message="The slot will be released so another student can take it."
        confirmLabel="Cancel signup"
        cancelLabel="Keep it"
        busy={saving}
        onConfirm={confirmCancel}
        onClose={() => setConfirmCancelId(null)}
      />
      <div className="px-4 py-3 border-b border-surface-200 bg-surface-50">
        <h3 className="text-sm font-semibold text-surface-900">My Upcoming Signups</h3>
      </div>
      {signups.length === 0 ? (
        <div className="p-8 text-center text-surface-400 text-sm">No upcoming signups</div>
      ) : (
        <div className="divide-y divide-surface-100">
          {signups.map(s => (
            <div key={s.signupId} className="px-4 py-3 flex items-center justify-between">
              <div>
                <div className="text-sm font-medium text-surface-900">{s.dateDisplay}</div>
                <div className="text-xs text-surface-500">
                  {s.startTime} — {s.endTime}
                  {s.classId && (
                    <span className="ml-2 px-1.5 py-0.5 rounded bg-surface-100 text-surface-600 font-medium">
                      {s.classId}
                      {classMap[s.classId] && <span className="text-surface-400 font-normal"> — {classMap[s.classId]}</span>}
                    </span>
                  )}
                  {s.isMakeup && (
                    <span
                      className="ml-2 px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-semibold"
                      title={s.makeupRequestId ? `Make-up hour for request ${s.makeupRequestId}` : 'Make-up hour'}
                    >
                      Make-up{s.makeupRequestId ? ` · ${s.makeupRequestId}` : ''}
                    </span>
                  )}
                </div>
              </div>
              {s.canCancel && (
                <button
                  type="button"
                  onClick={() => handleCancel(s.signupId)}
                  disabled={saving}
                  aria-label={`Cancel signup for ${s.dateDisplay}`}
                  className="px-3 py-1.5 text-xs font-medium bg-red-500 text-white rounded-lg hover:bg-red-600 disabled:opacity-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
                >
                  Cancel
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB 3: LAB CALENDAR (Instructor)
// ═══════════════════════════════════════════════════════════════════════════

function LabCalendarTab() {
  const now = new Date()
  const [year, setYear] = useState(now.getFullYear())
  const [month, setMonth] = useState(now.getMonth())
  const [editingDay, setEditingDay] = useState(null)
  const [conflictModal, setConflictModal] = useState(null)

  const { entries, loading, refresh } = useLabCalendar(year, month)
  const { saveDay, deleteDay, findConflictingSignups, cancelSignupsForClosure, saving } = useLabCalendarActions()

  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
  const dayHeaders = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

  const prevMonth = () => { if (month === 0) { setMonth(11); setYear(y => y - 1) } else setMonth(m => m - 1) }
  const nextMonth = () => { if (month === 11) { setMonth(0); setYear(y => y + 1) } else setMonth(m => m + 1) }

  // Build calendar grid
  const calDays = useMemo(() => {
    const first = new Date(year, month, 1)
    const last = new Date(year, month + 1, 0)
    const startDay = first.getDay()
    const totalDays = last.getDate()
    const prevLast = new Date(year, month, 0).getDate()
    const today = new Date()
    today.setHours(0, 0, 0, 0)

    const cells = []
    for (let i = startDay - 1; i >= 0; i--) {
      const d = prevLast - i
      const dt = new Date(year, month - 1, d)
      cells.push({ day: d, date: formatDateKey(dt), isOther: true, isToday: false })
    }
    for (let d = 1; d <= totalDays; d++) {
      const dt = new Date(year, month, d)
      cells.push({ day: d, date: formatDateKey(dt), isOther: false, isToday: dt.getTime() === today.getTime() })
    }
    const rem = (cells.length % 7) ? 7 - (cells.length % 7) : 0
    for (let d = 1; d <= rem; d++) {
      const dt = new Date(year, month + 1, d)
      cells.push({ day: d, date: formatDateKey(dt), isOther: true, isToday: false })
    }
    return cells
  }, [year, month])

  const handleEditDay = (dateStr) => {
    const entry = entries[dateStr]
    setEditingDay({
      date: dateStr,
      status: entry?.status || 'Open',
      startTime: entry ? `${String(entry.startHour).padStart(2, '0')}:00` : '08:00',
      endTime: entry ? `${String(entry.endHour).padStart(2, '0')}:00` : '16:00',
      maxStudents: entry?.maxStudents || 24,
      // Existing days keep their saved lunch (including null = no lunch);
      // only brand-new days default to a 12 PM lunch. Previously `?? 12`
      // silently re-added lunch to no-lunch days on every edit.
      lunchHour: entry ? entry.lunchHour : 12,
      notes: entry?.notes || '',
      // Hour-level closures within an Open day (e.g. 2-3pm faculty meeting)
      closedBlocks: Array.isArray(entry?.closedBlocks)
        ? entry.closedBlocks.map(b => ({ ...b }))
        : [],
      // Closed day that still owes full weekly hours (default: reduce them)
      keepRequiredHours: !!entry?.keepRequiredHours,
      // Text while editing; '' = work it out from the open days
      signupHours: entry?.signupHours != null ? String(entry.signupHours) : '',
    })
  }

  // Validate closed_blocks before save: must have start < end, both within
  // day hours (when status === 'Open'), and no zero-length ranges. Returns
  // { ok: true, blocks } on success, { ok: false, message } on failure.
  const validateClosedBlocks = (day) => {
    const blocks = Array.isArray(day.closedBlocks) ? day.closedBlocks : []
    if (day.status !== 'Open' || blocks.length === 0) {
      return { ok: true, blocks: [] }
    }
    const dayStartMin = timeToMinutes(day.startTime)
    const dayEndMin   = timeToMinutes(day.endTime)
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      const bs = timeToMinutes(b.start)
      const be = timeToMinutes(b.end)
      if (bs == null || be == null) {
        return { ok: false, message: `Closed period #${i + 1} is missing a start or end time.` }
      }
      if (be <= bs) {
        return { ok: false, message: `Closed period #${i + 1} ends before it starts.` }
      }
      if (dayStartMin != null && bs < dayStartMin) {
        return { ok: false, message: `Closed period #${i + 1} starts before the lab opens.` }
      }
      if (dayEndMin != null && be > dayEndMin) {
        return { ok: false, message: `Closed period #${i + 1} ends after the lab closes.` }
      }
    }
    return { ok: true, blocks }
  }

  // Today's local date key — a closure on a day that has already passed
  // defaults the "notify" checkbox OFF (there's no time left to rebook).
  const isPastDay = (dateStr) => dateStr < formatDateKey(new Date())

  const handleSave = async () => {
    if (!editingDay) return

    // Validate before any DB work
    const v = validateClosedBlocks(editingDay)
    if (!v.ok) {
      toast.error(v.message)
      return
    }

    const blocks = v.blocks

    // ── Whole day Closed ────────────────────────────────────────────────
    // Every active sign-up that day is stranded, so warn + cancel them all
    // (before 2026-11-10 this path saved straight through and left students
    // holding sign-ups on a closed day that they couldn't cancel).
    if (editingDay.status !== 'Open') {
      if (editingDay.keepRequiredHours && String(editingDay.signupHours || '').trim() !== '') {
        const n = Number(editingDay.signupHours)
        if (!Number.isInteger(n) || n < 0 || n > 40) {
          toast.error('Hours to book must be a whole number from 0 to 40, or left blank.')
          return
        }
      }
      const reason = (editingDay.notes || '').trim() || 'Lab closed'
      const conflicts = await findConflictingSignups(editingDay.date, [], { wholeDay: true, reason })
      if (conflicts === null) return            // read failed — nothing saved (toast already shown)
      if (conflicts.length === 0) {
        await saveDay({ ...editingDay, closedBlocks: [] })
        setEditingDay(null)
        refresh()
        return
      }
      setConflictModal({
        mode: 'closeDay',
        day: { ...editingDay, closedBlocks: [] },
        conflicts,
        reason,
        sendEmail: !isPastDay(editingDay.date),
      })
      return
    }

    // ── Open day with no closure blocks — nothing to cancel ─────────────
    if (blocks.length === 0) {
      await saveDay({ ...editingDay, closedBlocks: [] })
      setEditingDay(null)
      refresh()
      return
    }

    // Check for existing student signups that overlap any new closure block.
    // Only the *new* (or expanded) closures need a warning — but for simplicity
    // and predictability we re-check all current blocks on save, and only show
    // signups still active. This way the modal correctly reflects what will
    // actually be cancelled when Save is pressed.
    const conflicts = await findConflictingSignups(editingDay.date, blocks)
    if (conflicts === null) return              // read failed — nothing saved (toast already shown)
    if (conflicts.length === 0) {
      await saveDay({ ...editingDay, closedBlocks: blocks })
      setEditingDay(null)
      refresh()
      return
    }

    // Open conflict modal to confirm + offer to email
    setConflictModal({
      mode: 'blocks',
      day: { ...editingDay, closedBlocks: blocks },
      conflicts,
      reason: (blocks.find(b => (b.reason || '').trim())?.reason || 'Lab closed'),
      sendEmail: !isPastDay(editingDay.date),
    })
  }

  // Called from the conflict modal's Confirm button
  const handleConfirmConflict = async () => {
    if (!conflictModal) return
    const { mode, day, conflicts, sendEmail, reason } = conflictModal
    const fullDay = mode === 'closeDay' || mode === 'removeDay'

    // Cancel signups (and optionally notify) BEFORE persisting the closure so
    // that, even if persistence fails, students don't see a stale signup that
    // was supposedly cancelled.
    const result = await cancelSignupsForClosure({
      dateStr:         day.date,
      blockReason:     reason || 'Lab closed',
      affectedSignups: conflicts,
      sendEmail,
      fullDay,
    })

    // Persist the calendar change
    if (mode === 'removeDay') {
      await deleteDay(day.date)
    } else {
      await saveDay(day)
    }

    const n = result.cancelled
    const cancelledText = `Cancelled ${n} sign-up${n === 1 ? '' : 's'}`
    if (sendEmail) {
      if (result.emailFailed > 0) {
        toast.error(`${cancelledText}, but ${result.emailFailed} email${result.emailFailed === 1 ? '' : 's'} failed to send`)
      } else {
        toast.success(`${cancelledText}, sent ${result.emailed} email${result.emailed === 1 ? '' : 's'} and ${result.notified} bell notice${result.notified === 1 ? '' : 's'}`)
      }
    } else {
      toast.success(cancelledText)
    }

    setConflictModal(null)
    setEditingDay(null)
    refresh()
  }

  const handleDelete = async () => {
    if (!editingDay) return
    // Removing a day leaves it un-bookable, so any sign-ups on it are stranded
    // just like a Closed day — warn + cancel them first.
    const reason = (editingDay.notes || '').trim() || 'Lab day removed from the calendar'
    const conflicts = await findConflictingSignups(editingDay.date, [], { wholeDay: true, reason })
    if (conflicts === null) return              // read failed — nothing removed (toast already shown)
    if (conflicts.length > 0) {
      setConflictModal({
        mode: 'removeDay',
        day: { ...editingDay },
        conflicts,
        reason,
        sendEmail: !isPastDay(editingDay.date),
      })
      return
    }
    await deleteDay(editingDay.date)
    setEditingDay(null)
    refresh()
  }

  return (
    <div className="bg-white rounded-xl border border-surface-200 overflow-hidden">
      {/* Month Nav */}
      <div className="px-4 py-3 border-b border-surface-200 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-surface-900">Lab Calendar</h3>
        <div className="flex items-center gap-2">
          <button type="button" onClick={prevMonth} aria-label="Previous month" className="p-1.5 rounded hover:bg-surface-100 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><ChevronLeft size={16} aria-hidden="true" /></button>
          <span className="text-sm font-medium min-w-[140px] text-center">{monthNames[month]} {year}</span>
          <button type="button" onClick={nextMonth} aria-label="Next month" className="p-1.5 rounded hover:bg-surface-100 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"><ChevronRight size={16} aria-hidden="true" /></button>
        </div>
      </div>

      {/* Legend */}
      <div className="flex gap-4 justify-center text-xs text-surface-500 py-2 border-b border-surface-100 flex-wrap">
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-emerald-100 border border-emerald-300" /> Open</span>
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-red-50 border border-red-200" /> Closed</span>
        <span className="flex items-center gap-1.5">
          <span className="w-3 h-3 rounded-sm bg-emerald-100 border border-emerald-300 relative">
            <Ban size={8} className="absolute -top-1 -right-1 text-red-500 bg-white rounded-full" aria-hidden="true" />
          </span>
          Open with closure(s)
        </span>
        <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-surface-50 border border-surface-200" /> Not Set</span>
      </div>

      {/* Calendar Grid */}
      <div className="p-3">
        <div className="grid grid-cols-7 gap-1">
          {dayHeaders.map(d => (
            <div key={d} className="p-1.5 text-center text-xs font-semibold text-surface-500 bg-surface-50 rounded">
              {d}
            </div>
          ))}
          {calDays.map((cell, i) => {
            const entry = entries[cell.date]
            const closureCount = (entry?.closedBlocks || []).length
            let bgClass = 'bg-white border-surface-200'
            if (cell.isOther) bgClass = 'bg-surface-50/50 border-surface-100 opacity-40'
            else if (cell.isToday) bgClass = 'bg-blue-50 border-blue-300'
            if (entry?.status === 'Open') bgClass = 'bg-emerald-50 border-emerald-300'
            if (entry?.status === 'Closed') bgClass = 'bg-red-50 border-red-200'

            return (
              <button
                key={i}
                type="button"
                onClick={() => handleEditDay(cell.date)}
                className={`text-left min-h-[70px] border-2 rounded-lg p-1.5 cursor-pointer hover:border-brand-400 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 transition-colors ${bgClass}`}
                aria-label={
                  `${cell.date}` +
                  (entry ? ` — ${entry.status}` : ' — Not set') +
                  (entry?.keepRequiredHours ? ', required hours not reduced' : '') +
                  (closureCount > 0 ? `, ${closureCount} closed period${closureCount === 1 ? '' : 's'}` : '') +
                  '. Click to edit.'
                }
              >
                <div className="flex items-start justify-between gap-1">
                  <div className="text-sm font-bold text-surface-900">{cell.day}</div>
                  {closureCount > 0 && entry?.status === 'Open' && (
                    <span
                      className="inline-flex items-center gap-0.5 text-[8px] font-bold bg-red-100 text-red-700 px-1 py-0.5 rounded leading-none"
                      title={`${closureCount} closed period${closureCount === 1 ? '' : 's'}`}
                    >
                      <Ban size={8} aria-hidden="true" /> {closureCount}
                    </span>
                  )}
                </div>
                {entry && (
                  <>
                    <div className={`text-[8px] font-bold mt-0.5 px-1 py-0.5 rounded inline-block ${
                      entry.status === 'Open' ? 'bg-emerald-400 text-white' : 'bg-red-400 text-white'
                    }`}>
                      {entry.status.toUpperCase()}
                    </div>
                    {entry.status === 'Open' && (
                      <div className="text-[9px] text-surface-500 mt-0.5">
                        {entry.startHour}-{entry.endHour}h · {entry.maxStudents}/hr
                      </div>
                    )}
                    {entry.keepRequiredHours && (
                      <div className="text-[10px] font-semibold text-surface-700 mt-0.5">Full hours</div>
                    )}
                    {entry.notes && (
                      <div className="text-[9px] text-surface-400 truncate">{entry.notes}</div>
                    )}
                  </>
                )}
              </button>
            )
          })}
        </div>
        <p className="text-center text-xs text-surface-400 mt-3">Click any day to set hours</p>
      </div>

      {/* Edit Day Modal */}
      {editingDay && (
        <div
          className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4"
          onClick={() => setEditingDay(null)}
          role="dialog"
          aria-modal="true"
          aria-label={`Edit lab calendar for ${editingDay.date}`}
        >
          <div className="bg-white rounded-xl w-full max-w-md shadow-xl max-h-[90vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="px-4 py-3 border-b border-surface-200 flex items-center justify-between flex-shrink-0">
              <span className="font-semibold text-sm">{editingDay.date}</span>
              <button onClick={() => setEditingDay(null)} aria-label="Close" className="text-surface-400 hover:text-surface-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"><X size={18} aria-hidden="true" /></button>
            </div>
            <div className="p-4 space-y-4 overflow-y-auto">
              {/* Status Toggle */}
              <div className="flex gap-2">
                <button
                  onClick={() => setEditingDay(d => ({ ...d, status: 'Open' }))}
                  className={`flex-1 py-2.5 min-h-[44px] rounded-lg border-2 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
                    editingDay.status === 'Open' ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-surface-200 text-surface-500'
                  }`}
                  aria-pressed={editingDay.status === 'Open'}
                >Lab Open</button>
                <button
                  onClick={() => setEditingDay(d => ({ ...d, status: 'Closed' }))}
                  className={`flex-1 py-2.5 min-h-[44px] rounded-lg border-2 text-sm font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
                    editingDay.status === 'Closed' ? 'border-red-500 bg-red-50 text-red-700' : 'border-surface-200 text-surface-500'
                  }`}
                  aria-pressed={editingDay.status === 'Closed'}
                >Lab Closed</button>
              </div>

              {editingDay.status === 'Closed' && (
                <ClosedDayHoursChoice
                  keepRequiredHours={!!editingDay.keepRequiredHours}
                  onChange={(keep) => setEditingDay(d => ({ ...d, keepRequiredHours: keep }))}
                  signupHours={editingDay.signupHours}
                  onSignupHoursChange={(v) => setEditingDay(d => ({ ...d, signupHours: v }))}
                />
              )}

              {editingDay.status === 'Open' && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="text-xs font-medium text-surface-600">
                      Start
                      <input type="time" value={editingDay.startTime} onChange={e => setEditingDay(d => ({ ...d, startTime: e.target.value }))}
                        className="mt-1 w-full px-3 py-2 border border-surface-200 rounded-lg text-sm" />
                    </label>
                    <label className="text-xs font-medium text-surface-600">
                      End
                      <input type="time" value={editingDay.endTime} onChange={e => setEditingDay(d => ({ ...d, endTime: e.target.value }))}
                        className="mt-1 w-full px-3 py-2 border border-surface-200 rounded-lg text-sm" />
                    </label>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                    <label className="text-xs font-medium text-surface-600 block">
                      Lunch Break
                      <select value={editingDay.lunchHour != null ? String(editingDay.lunchHour) : ''} onChange={e => setEditingDay(d => ({ ...d, lunchHour: parseLunch(e.target.value) }))}
                        aria-describedby="lunch-break-hint"
                        className="mt-1 w-full px-3 py-2 border border-surface-200 rounded-lg text-sm">
                        <option value="">No Lunch</option>
                        {LUNCH_OPTIONS.map(o => (
                          <option key={o.value} value={String(o.value)}>{o.label}</option>
                        ))}
                      </select>
                    </label>
                    <p id="lunch-break-hint" className="mt-1 text-[11px] text-surface-500">
                      {editingDay.lunchHour != null
                        ? `Help is off ${formatLunchRange(editingDay.lunchHour)}. Students can still sign up.`
                        : 'One hour. Help is off during lunch; students can still sign up.'}
                    </p>
                    </div>
                    <label className="text-xs font-medium text-surface-600">
                      Max/Hour
                      <input type="number" min="1" value={editingDay.maxStudents} onChange={e => setEditingDay(d => ({ ...d, maxStudents: parseInt(e.target.value) || 24 }))}
                        className="mt-1 w-full px-3 py-2 border border-surface-200 rounded-lg text-sm" />
                    </label>
                  </div>

                  {/* ─── Closed Periods (hour-level closures) ─────────────── */}
                  <ClosedPeriodsEditor
                    blocks={editingDay.closedBlocks || []}
                    dayStartTime={editingDay.startTime}
                    dayEndTime={editingDay.endTime}
                    onChange={(blocks) => setEditingDay(d => ({ ...d, closedBlocks: blocks }))}
                  />
                </>
              )}

              <label className="text-xs font-medium text-surface-600">
                Notes
                <input type="text" value={editingDay.notes} onChange={e => setEditingDay(d => ({ ...d, notes: e.target.value }))}
                  placeholder="e.g. Holiday" className="mt-1 w-full px-3 py-2 border border-surface-200 rounded-lg text-sm" />
              </label>

              {/* Closure impact on required hours (program policy) */}
              <ClosureImpactNote date={editingDay.date} pendingStatus={editingDay.status} pendingKeepHours={!!editingDay.keepRequiredHours} pendingSignupHours={editingDay.signupHours} />
            </div>
            <div className="px-4 py-3 border-t border-surface-200 flex justify-between flex-shrink-0">
              <button onClick={handleDelete} disabled={saving}
                className="px-3 py-2 text-xs font-medium text-red-600 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100 disabled:opacity-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                Remove
              </button>
              <div className="flex gap-2">
                <button onClick={() => setEditingDay(null)} className="px-3 py-2 text-xs font-medium bg-surface-100 rounded-lg hover:bg-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                  Cancel
                </button>
                <button onClick={handleSave} disabled={saving}
                  className="px-4 py-2 text-xs font-medium bg-brand-600 text-white rounded-lg hover:bg-brand-700 disabled:opacity-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                  {saving ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : 'Save'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Conflict Warning Sub-Modal */}
      {conflictModal && (
        <ClosureConflictModal
          modal={conflictModal}
          saving={saving}
          onCancel={() => setConflictModal(null)}
          onToggleEmail={(checked) => setConflictModal(m => ({ ...m, sendEmail: checked }))}
          onConfirm={handleConfirmConflict}
        />
      )}
    </div>
  )
}

// ─── Closed-day hours choice (Lab Calendar edit modal) ──────────────────────
//
// Shown only while a day is set to Closed. "Reduce" is the normal closure
// policy; "Keep full hours" is for days the class works somewhere else (e.g. a
// robotics tournament), saved as lab_calendar.keep_required_hours. Native
// radios in a fieldset: arrow keys and screen-reader grouping work as standard.

function ClosedDayHoursChoice({ keepRequiredHours, onChange, signupHours, onSignupHoursChange }) {
  const options = [
    { keep: false, label: 'Reduce required hours', hint: 'Holiday, weather, instructor out' },
    { keep: true, label: 'Keep full hours', hint: 'Students work elsewhere, such as a tournament' },
  ]
  return (
    <fieldset>
      <legend className="text-xs font-medium text-surface-600 mb-1">Required hours this week</legend>
      <div className="space-y-2">
        {options.map(o => {
          const checked = keepRequiredHours === o.keep
          return (
            <label
              key={String(o.keep)}
              className={`flex items-center gap-3 min-h-[44px] px-3 py-2 rounded-lg border-2 cursor-pointer transition-colors focus-within:ring-2 focus-within:ring-brand-500 focus-within:ring-offset-1 ${
                checked ? 'border-brand-500 bg-brand-50' : 'border-surface-200 hover:border-surface-300'
              }`}
            >
              <input
                type="radio"
                name="closed-day-hours"
                checked={checked}
                onChange={() => onChange(o.keep)}
                className="w-4 h-4 flex-shrink-0"
              />
              <span>
                <span className="block text-sm font-medium text-surface-900">{o.label}</span>
                <span className="block text-xs text-surface-600">{o.hint}</span>
              </span>
            </label>
          )
        })}
      </div>
      {keepRequiredHours && (
        <div className="mt-3">
          <label htmlFor="closed-day-signup-hours" className="block text-xs font-medium text-surface-600">
            Hours to book in Lab Sign Up this week (per class)
          </label>
          <input
            id="closed-day-signup-hours"
            type="number"
            inputMode="numeric"
            min="0"
            max="40"
            step="1"
            value={signupHours ?? ''}
            onChange={e => onSignupHoursChange(e.target.value)}
            aria-describedby="closed-day-signup-hours-hint"
            className="mt-1 w-28 min-h-[44px] px-3 py-2 border border-surface-400 rounded-lg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
          />
          <p id="closed-day-signup-hours-hint" className="mt-1 text-xs text-surface-600">
            For example, 2 for a final exam. Leave blank to use the lab days still open.
            If more than one closed day this week has a number, the highest is used.
          </p>
        </div>
      )}
    </fieldset>
  )
}

// ─── Closure Impact Note (Lab Calendar edit modal) ──────────────────────────
//
// Shows instructors what marking a day Closed does to that week's required
// lab hours: required × (open lab days / scheduled lab days). Reads the
// week's other closures live (they may sit in an adjacent month, outside the
// calendar grid's fetch) and overlays the status being edited before save.
// role="status" so screen readers announce the change when toggling.

function ClosureImpactNote({ date, pendingStatus, pendingKeepHours = false, pendingSignupHours = '' }) {
  const monday = mondayKeyOf(date)
  const { overlay, loading } = useClosureOverlay({ rangeStart: monday, rangeEnd: monday, enabled: !!monday })
  if (!monday) return null

  const closed = new Set(overlay.closedDates)
  if (pendingStatus === 'Closed') closed.add(date)
  else closed.delete(date)
  const keepHours = new Set(overlay.keepHoursDates)
  if (pendingStatus === 'Closed' && pendingKeepHours) keepHours.add(date)
  else keepHours.delete(date)
  const info = prorationForWeek({ mondayKey: monday, visibleDays: overlay.visibleDays, closedDates: closed, keepHoursDates: keepHours })
  const fullHoursDays = info.fullHoursDates.length
  // Example for an 8-hour class: hours to work vs. hours to book
  const signupHoursByDate = { ...overlay.signupHoursByDate }
  delete signupHoursByDate[date]
  if (keepHours.has(date) && String(pendingSignupHours ?? '').trim() !== '' && Number.isFinite(Number(pendingSignupHours))) {
    signupHoursByDate[date] = Number(pendingSignupHours)
  }
  const example = weekSignupRequirement(
    buildClosureOverlay({ closedDates: closed, keepHoursDates: keepHours, signupHoursByDate, visibleDays: overlay.visibleDays }),
    { baseHours: 8, mondayKey: monday, isFinals: false }
  )
  const pct = Math.round(info.factor * 100)
  const thisDayCounts = overlay.visibleDays.includes(new Date(date + 'T00:00:00').getDay())

  return (
    <div
      role="status"
      aria-live="polite"
      className={`rounded-lg border px-3 py-2 text-xs ${
        info.adjusted ? 'border-sky-200 bg-sky-50 text-sky-900' : 'border-surface-200 bg-surface-50 text-surface-600'
      }`}
    >
      <div className="flex items-start gap-2">
        <Info size={14} aria-hidden="true" className="mt-0.5 flex-shrink-0" />
        <div>
          <div className="font-semibold">Required hours this week: {pct}%</div>
          {loading ? (
            <div>Checking this week's closures…</div>
          ) : !thisDayCounts ? (
            <div>This day is not a scheduled lab day, so closing it does not change required hours.</div>
          ) : info.adjusted ? (
            <div>
              {info.open} of {info.scheduled} lab days {fullHoursDays > 0 ? 'count toward hours' : 'open'}
              {info.closed > 1 ? ` (${info.closed} closed days this week)` : ''}.
              Example: an 8-hour requirement becomes {prorateHours(8, info)} hours. Applies automatically on save.
              {example.eventHours > 0 && ` Students book ${example.hours} of them in Lab Sign Up and do ${example.eventHours} at the event.`}
            </div>
          ) : fullHoursDays > 0 ? (
            <div>
              {fullHoursDays === 1 ? 'A closed day this week keeps' : `${fullHoursDays} closed days this week keep`} full hours,
              so students still owe their normal requirement.
              Example: for an 8-hour class, students book {example.hours} in Lab Sign Up and do {example.eventHours} at the event.
            </div>
          ) : (
            <div>All {info.scheduled} scheduled lab days are open — no adjustment.</div>
          )}
        </div>
      </div>
    </div>
  )
}

// ─── Closed Periods Editor (sub-form of LabCalendarTab edit modal) ──────────
//
// Edits an array of { start, end, reason } closure blocks. Used inside the
// LabCalendarTab edit modal to mark hour ranges as closed within an Open day
// (e.g. "2-3pm offsite meeting"). Quick presets cover the common cases.

function ClosedPeriodsEditor({ blocks, dayStartTime, dayEndTime, onChange }) {
  const addBlock = (preset = null) => {
    const next = [...(blocks || [])]
    if (preset) {
      next.push(preset)
    } else {
      // Default new block: one hour starting at the day's start time
      const startMin = timeToMinutes(dayStartTime) ?? 8 * 60
      next.push({
        start:  minutesToTimeStr(startMin),
        end:    minutesToTimeStr(startMin + 60),
        reason: '',
      })
    }
    onChange(next)
  }

  const updateBlock = (idx, patch) => {
    const next = blocks.map((b, i) => i === idx ? { ...b, ...patch } : b)
    onChange(next)
  }

  const removeBlock = (idx) => {
    onChange(blocks.filter((_, i) => i !== idx))
  }

  return (
    <fieldset className="border border-surface-200 rounded-lg p-3 space-y-2">
      <legend className="text-xs font-semibold text-surface-700 px-1 inline-flex items-center gap-1">
        <Ban size={12} aria-hidden="true" /> Closed Periods
      </legend>
      <p className="text-[11px] text-surface-500 -mt-1">
        Mark specific hour ranges as closed (e.g. faculty meeting 2-3pm). Students will see these as closed in the signup grid.
      </p>

      {(blocks || []).length === 0 && (
        <p className="text-[11px] text-surface-400 italic py-1">No closed periods. Lab is open the entire scheduled time.</p>
      )}

      {(blocks || []).map((b, idx) => (
        <div key={idx} className="grid grid-cols-[1fr_1fr_1.2fr_auto] gap-2 items-end bg-surface-50 rounded-md p-2">
          <label className="text-[10px] font-medium text-surface-600">
            <span className="block mb-0.5">Start</span>
            <input
              type="time"
              value={b.start || ''}
              onChange={e => updateBlock(idx, { start: e.target.value })}
              className="w-full px-2 py-1.5 border border-surface-200 rounded text-xs"
              aria-label={`Closed period ${idx + 1} start time`}
            />
          </label>
          <label className="text-[10px] font-medium text-surface-600">
            <span className="block mb-0.5">End</span>
            <input
              type="time"
              value={b.end || ''}
              onChange={e => updateBlock(idx, { end: e.target.value })}
              className="w-full px-2 py-1.5 border border-surface-200 rounded text-xs"
              aria-label={`Closed period ${idx + 1} end time`}
            />
          </label>
          <label className="text-[10px] font-medium text-surface-600">
            <span className="block mb-0.5">Reason</span>
            <input
              type="text"
              value={b.reason || ''}
              onChange={e => updateBlock(idx, { reason: e.target.value })}
              placeholder="e.g. Faculty meeting"
              className="w-full px-2 py-1.5 border border-surface-200 rounded text-xs"
              aria-label={`Closed period ${idx + 1} reason`}
              maxLength={80}
            />
          </label>
          <button
            type="button"
            onClick={() => removeBlock(idx)}
            className="p-1.5 text-red-500 hover:bg-red-50 rounded border border-transparent hover:border-red-200 self-end min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-w-[44px] inline-flex items-center justify-center"
            aria-label={`Remove closed period ${idx + 1}`}
            title="Remove this closed period"
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
        </div>
      ))}

      <div className="flex flex-wrap gap-2 pt-1">
        <button
          type="button"
          onClick={() => addBlock()}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-brand-700 bg-brand-50 border border-brand-200 rounded hover:bg-brand-100 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
        >
          <Plus size={12} aria-hidden="true" /> Add closed period
        </button>

        {/* Quick presets */}
        <button
          type="button"
          onClick={() => addBlock({ start: '14:00', end: '15:00', reason: '' })}
          className="px-2.5 py-1.5 text-[11px] font-medium text-surface-700 bg-surface-100 border border-surface-200 rounded hover:bg-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
          title="Add a 2:00–3:00 PM block"
        >
          + 2-3 PM
        </button>
        <button
          type="button"
          onClick={() => addBlock({ start: '09:00', end: '10:00', reason: '' })}
          className="px-2.5 py-1.5 text-[11px] font-medium text-surface-700 bg-surface-100 border border-surface-200 rounded hover:bg-surface-200 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
          title="Add a 9:00–10:00 AM block"
        >
          + 9-10 AM
        </button>
        <button
          type="button"
          onClick={() => {
            const startMin = timeToMinutes(dayStartTime) ?? 8 * 60
            const endMin   = timeToMinutes(dayEndTime)   ?? 16 * 60
            const noonMin  = 12 * 60
            const closeStart = noonMin <= startMin ? startMin : noonMin
            if (closeStart >= endMin) return
            addBlock({ start: minutesToTimeStr(closeStart), end: minutesToTimeStr(endMin), reason: '' })
          }}
          className="px-2.5 py-1.5 min-h-[44px] text-[11px] font-medium text-surface-700 bg-surface-100 border border-surface-200 rounded hover:bg-surface-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
          title="Closed afternoon (noon to end of day)"
        >
          + Afternoon
        </button>
      </div>
    </fieldset>
  )
}

// ─── Closure Conflict Warning Modal ────────────────────────────────────────
//
// Shown when an instructor's calendar change would strand existing
// (non-cancelled) student signups. Lists every affected student and offers
// to notify them (email + notification bell) when their signup is cancelled.
//   mode 'blocks'    — closed period(s) added inside an Open day
//   mode 'closeDay'  — the whole day set to Closed
//   mode 'removeDay' — the day removed from the lab calendar

function ClosureConflictModal({ modal, saving, onCancel, onConfirm, onToggleEmail }) {
  const dialogRef = useDialogA11y(true, onCancel)
  const { conflicts, sendEmail, day, mode = 'blocks', reason = '' } = modal
  const n = conflicts.length
  const studentCount = useMemo(
    () => new Set(conflicts.map(c => String(c.userEmail || '').toLowerCase())).size,
    [conflicts]
  )
  const dayLabel = (() => {
    const d = new Date(String(day.date).substring(0, 10) + 'T00:00:00')
    return isNaN(d.getTime())
      ? day.date
      : d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })
  })()
  const confirmLabel = mode === 'closeDay'
    ? `Cancel ${n} sign-up${n === 1 ? '' : 's'} & close day`
    : mode === 'removeDay'
      ? `Cancel ${n} sign-up${n === 1 ? '' : 's'} & remove day`
      : `Cancel ${n} signup${n === 1 ? '' : 's'} & save closure`

  // Group conflicts by hour for display
  const grouped = useMemo(() => {
    const map = new Map()
    for (const c of conflicts) {
      const key = `${c.startTime}-${c.endTime}`
      if (!map.has(key)) map.set(key, { startMin: c.startMin, items: [] })
      map.get(key).items.push(c)
    }
    return [...map.entries()]
      .sort((a, b) => a[1].startMin - b[1].startMin)
      .map(([key, v]) => ({ timeKey: key, ...v }))
  }, [conflicts])

  const fmt = (timeStr) => {
    const m = timeToMinutes(timeStr)
    if (m == null) return timeStr
    const h = Math.floor(m / 60)
    const mm = m % 60
    const ampm = h >= 12 ? 'PM' : 'AM'
    const dispH = h % 12 || 12
    return mm === 0 ? `${dispH}:00 ${ampm}` : `${dispH}:${String(mm).padStart(2, '0')} ${ampm}`
  }

  return (
    <div
      className="fixed inset-0 bg-black/60 z-[60] flex items-center justify-center p-4"
      onClick={onCancel}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="closure-conflict-title"
        aria-describedby="closure-conflict-desc"
        className="bg-white rounded-xl w-full max-w-md shadow-2xl max-h-[90vh] flex flex-col"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-surface-200 flex items-center justify-between flex-shrink-0 bg-amber-50">
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="text-amber-600" aria-hidden="true" />
            <span id="closure-conflict-title" className="font-semibold text-sm text-amber-900">
              Existing signups will be cancelled
            </span>
          </div>
          <button onClick={onCancel} aria-label="Cancel" className="text-surface-500 hover:text-surface-700 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto">
          {mode === 'blocks' ? (
            <p id="closure-conflict-desc" className="text-xs text-surface-600 leading-relaxed">
              <strong>{n}</strong> student signup{n === 1 ? '' : 's'} on{' '}
              <strong>{day.date}</strong> overlap{n === 1 ? 's' : ''} the closure period
              {(day.closedBlocks || []).length === 1 ? '' : 's'} you've added. Saving will cancel
              {n === 1 ? ' this signup' : ' these signups'} so {n === 1 ? 'the student' : 'students'} can pick a different time.
            </p>
          ) : (
            <p id="closure-conflict-desc" className="text-xs text-surface-600 leading-relaxed">
              <strong>{dayLabel}</strong> has <strong>{n}</strong> hour{n === 1 ? '' : 's'} signed up
              by <strong>{studentCount}</strong> student{studentCount === 1 ? '' : 's'}.{' '}
              {mode === 'closeDay' ? 'Closing the day' : 'Removing the day'} will cancel every one of them,
              so they stop counting toward the students' weekly hours.
              {reason ? <> Reason given to students: <strong>{reason}</strong>.</> : null}
            </p>
          )}

          <div className="border border-surface-200 rounded-lg divide-y divide-surface-100 max-h-[40vh] overflow-y-auto">
            {grouped.map(group => (
              <div key={group.timeKey} className="bg-white">
                <div className="px-3 py-1.5 bg-red-50 text-red-700 text-[11px] font-bold uppercase tracking-wide">
                  {fmt(group.items[0].startTime)} – {fmt(group.items[0].endTime)}
                  <span className="ml-2 text-red-500 font-normal normal-case">
                    {group.items.length} signup{group.items.length === 1 ? '' : 's'}
                  </span>
                </div>
                <ul className="divide-y divide-surface-50">
                  {group.items.map(c => (
                    <li key={c.signupId} className="px-3 py-1.5 text-xs flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="font-medium text-surface-900 truncate">{c.userName || c.userEmail}</div>
                        <div className="text-surface-500 text-[10px] truncate">
                          {c.userEmail}{c.classId ? ` · ${c.classId}` : ''}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>

          <label className="flex items-start gap-2 p-2.5 bg-surface-50 border border-surface-200 rounded-lg cursor-pointer">
            <input
              type="checkbox"
              checked={!!sendEmail}
              onChange={e => onToggleEmail(e.target.checked)}
              className="mt-0.5"
              aria-describedby="closure-email-help"
            />
            <span className="flex-1">
              <span className="flex items-center gap-1.5 text-xs font-medium text-surface-800">
                <Mail size={12} aria-hidden="true" /> Notify each student about the cancellation
              </span>
              <span id="closure-email-help" className="text-[10px] text-surface-500 block mt-0.5">
                Sends an email and a notification-bell notice listing the cancelled hours and the reason, and asks them to pick another time if they still need hours.
              </span>
            </span>
          </label>
        </div>

        <div className="px-4 py-3 border-t border-surface-200 flex justify-end gap-2 flex-shrink-0">
          <button
            onClick={onCancel}
            disabled={saving}
            className="px-3 py-2 text-xs font-medium bg-surface-100 rounded-lg hover:bg-surface-200 disabled:opacity-50 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
          >
            Back to edit
          </button>
          <button
            onClick={onConfirm}
            disabled={saving}
            className="px-4 py-2 text-xs font-semibold bg-red-600 text-white rounded-lg hover:bg-red-700 disabled:opacity-50 inline-flex items-center gap-1.5 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
          >
            {saving ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />}
            {saving ? 'Working…' : confirmLabel}
          </button>
          <span className="sr-only" role="status" aria-live="polite">
            {saving ? 'Cancelling sign-ups, please wait.' : ''}
          </span>
        </div>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB 4: DAILY ROSTER (Instructor)
// ═══════════════════════════════════════════════════════════════════════════

function DailyRosterTab() {
  const [dateStr, setDateStr] = useState(formatDateKey(new Date()))
  const { signups, loading } = useDailyRoster(dateStr)
  const [classMap, setClassMap] = useState({})

  // Load class name map
  useEffect(() => {
    async function loadClasses() {
      const { data, error } = await supabase
        .from('classes')
        .select('course_id, course_name')
        .eq('status', 'Active')
      if (error) { console.warn('[LabSignup] class-name lookup failed (keeping last map):', error.message); return }
      const map = {}
      ;(data || []).forEach(c => { map[c.course_id] = c.course_name || '' })
      setClassMap(map)
    }
    loadClasses()
  }, [])

  // Group by hour
  const grouped = useMemo(() => {
    const map = {}
    signups.forEach(s => {
      const hour = getHourFromTime(s.start_time) ?? 0
      if (!map[hour]) map[hour] = []
      map[hour].push(s)
    })
    return Object.entries(map).sort(([a], [b]) => parseInt(a) - parseInt(b))
  }, [signups])

  return (
    <div className="bg-white rounded-xl border border-surface-200 overflow-hidden">
      <div className="px-4 py-3 border-b border-surface-200 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-surface-900">Daily Roster</h3>
        <div className="flex items-center gap-2">
          <input type="date" value={dateStr} onChange={e => setDateStr(e.target.value)} aria-label="Roster date"
            className="px-3 py-1.5 min-h-[44px] border border-surface-200 rounded-lg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
          <button onClick={() => window.print()}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-500 text-white text-sm font-medium rounded-lg hover:bg-emerald-600 min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            <Printer size={14} aria-hidden="true" /> Print
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex justify-center py-12"><Loader2 size={24} className="animate-spin text-brand-600" aria-hidden="true" /></div>
      ) : grouped.length === 0 ? (
        <div className="p-8 text-center text-surface-400 text-sm">No signups for this date</div>
      ) : (
        <div className="p-4 space-y-3">
          {grouped.map(([hour, students]) => (
            <div key={hour} className="border border-surface-200 rounded-lg overflow-hidden">
              <div className="bg-brand-600 text-white px-4 py-2.5 font-semibold text-sm">
                {formatHour(parseInt(hour))}
                <span className="ml-2 opacity-70 text-xs">({students.length} student{students.length > 1 ? 's' : ''})</span>
              </div>
              <div className="divide-y divide-surface-100">
                {students.map(s => (
                  <div key={s.signup_id} className="px-4 py-2.5 flex items-center gap-3 text-sm">
                    <span className="font-medium text-surface-900">{s.user_name}</span>
                    {s.class_id && (
                      <span className="text-xs text-surface-500">
                        <span className="font-medium text-surface-700">{s.class_id}</span>
                        {classMap[s.class_id] && (
                          <span className="text-surface-400 ml-1">— {classMap[s.class_id]}</span>
                        )}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// TAB 5: ADMIN SIGNUP (Instructor Override)
// ═══════════════════════════════════════════════════════════════════════════

/** Selected hours → readable lines ("Tue 9/22 · 8:00 AM – 11:00 AM · RICT1610 · 3 hrs"). */
function describeSlots(slots) {
  return mergeSignupBlocks((slots || []).map(sl => ({
    signup_id: sl.id, date: sl.date, start_time: sl.start, end_time: sl.end, class_id: sl.classId, is_makeup: sl.isMakeup,
  }))).map(b => ({
    key: `${b.date}_${b.start}_${b.classId}_${b.isMakeup}`,
    text: `${formatShortDay(b.date)} · ${formatHour(parseInt(b.start, 10))} – ${formatHour(parseInt(b.end, 10))} · ${b.classId || 'no class'} · ${b.hours} hr${b.hours === 1 ? '' : 's'}${b.isMakeup ? ' · make-up' : ''}`,
  }))
}

/**
 * Confirm dialog for the two edits in "This student's week": remove hours, or
 * move them to another class. Own component (not ConfirmDialog) because it
 * holds form controls — class picker, "email the student" and a note.
 * Same look and the same a11y contract as ConfirmDialog: useDialogA11y (focus
 * trap, Esc, focus restore, stacked-dialog aware), role="dialog", aria-modal,
 * labelled + described, 44px targets, focus-visible rings.
 */
function StudentWeekActionDialog({ mode, student, slots, classOptions, busy, onConfirm, onClose }) {
  const dialogRef = useDialogA11y(true, busy ? () => {} : onClose)
  const isRemove = mode === 'remove'
  const firstName = student?.firstName || 'this student'
  const [toClass, setToClass] = useState('')
  const [sendEmail, setSendEmail] = useState(true)
  const [note, setNote] = useState('')

  // Change class: make-up hours stay put (their tag points at a request for a
  // specific class), and hours already in the chosen class need nothing.
  const makeupSkipped = isRemove ? [] : slots.filter(sl => sl.isMakeup)
  const alreadyThere = isRemove || !toClass ? [] : slots.filter(sl => !sl.isMakeup && sl.classId === toClass)
  const affected = isRemove ? slots : slots.filter(sl => !sl.isMakeup && (!toClass || sl.classId !== toClass))
  const lines = describeSlots(affected)
  const canConfirm = !busy && affected.length > 0 && (isRemove || !!toClass)
  const n = affected.length

  return (
    <div
      className="fixed inset-0 z-[9100] flex items-center justify-center bg-black/50 p-4"
      onClick={e => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="sw-action-title" aria-describedby="sw-action-desc"
        className="bg-white rounded-xl w-full max-w-md shadow-xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-surface-200">
          <h3 id="sw-action-title" className="text-sm font-semibold text-surface-900">
            {isRemove ? `Remove ${n} hour${n === 1 ? '' : 's'} for ${firstName}?` : `Move ${firstName}’s hours to another class`}
          </h3>
          <button type="button" onClick={onClose} disabled={busy} aria-label="Close"
            className="min-w-[44px] min-h-[44px] inline-flex items-center justify-center rounded-lg text-surface-500 hover:bg-surface-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:opacity-50">
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="p-4 space-y-3 overflow-y-auto text-sm text-surface-700">
          <p id="sw-action-desc">
            {isRemove
              ? <>These sign-ups will be cancelled. This works after the Sunday deadline and is recorded in the audit log under your name.</>
              : <>The time stays the same — only the class the hours count toward changes. Recorded in the audit log under your name.</>}
          </p>

          {!isRemove && (
            <label className="block text-xs font-medium text-surface-600">
              Move to class <span aria-hidden="true" className="text-red-700">*</span>
              <select value={toClass} onChange={e => setToClass(e.target.value)} required aria-required="true"
                className="mt-1 w-full px-3 py-2.5 min-h-[44px] border border-surface-200 rounded-lg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
                <option value="">— Select class —</option>
                {classOptions.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
          )}

          <div>
            <p className="text-xs font-medium text-surface-600 mb-1">{isRemove ? 'Removing' : 'Moving'} {n} hour{n === 1 ? '' : 's'}:</p>
            {lines.length === 0
              ? <p className="text-xs text-surface-600">Nothing to change with this choice.</p>
              : <ul className="text-xs text-surface-800 border border-surface-100 rounded-md divide-y divide-surface-100">
                  {lines.map(l => <li key={l.key} className="px-2.5 py-1.5">{l.text}</li>)}
                </ul>}
            {makeupSkipped.length > 0 && (
              <p className="mt-1.5 text-xs text-amber-800">
                {makeupSkipped.length} make-up hour{makeupSkipped.length === 1 ? ' is' : 's are'} left where {makeupSkipped.length === 1 ? 'it is' : 'they are'} — a make-up hour is tied to the class it makes up for.
              </p>
            )}
            {alreadyThere.length > 0 && (
              <p className="mt-1.5 text-xs text-surface-600">
                {alreadyThere.length} selected hour{alreadyThere.length === 1 ? ' is' : 's are'} already under {toClass}.
              </p>
            )}
          </div>

          <div className="border-t border-surface-100 pt-3 space-y-2">
            <label className="flex items-center gap-2.5 min-h-[44px] text-sm text-surface-800 cursor-pointer">
              <input type="checkbox" checked={sendEmail} onChange={e => setSendEmail(e.target.checked)}
                className="w-5 h-5 rounded border-surface-300 text-brand-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1" />
              <span>Email {firstName} about this change</span>
            </label>
            {sendEmail && (
              <label className="block text-xs font-medium text-surface-600">
                Note to include <span className="font-normal">(optional)</span>
                <textarea value={note} onChange={e => setNote(e.target.value.slice(0, 500))} rows={2} maxLength={500}
                  aria-describedby="sw-action-note-help"
                  className="mt-1 w-full px-3 py-2 border border-surface-200 rounded-lg text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" />
                <span id="sw-action-note-help" className="font-normal text-surface-600">{500 - note.length} characters left. The email lists the hours above and names you.</span>
              </label>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 px-4 py-3 border-t border-surface-200">
          <button type="button" onClick={onClose} disabled={busy}
            className="px-4 min-h-[44px] rounded-lg text-sm font-medium text-surface-700 bg-surface-100 hover:bg-surface-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 disabled:opacity-50">
            Cancel
          </button>
          <button type="button" disabled={!canConfirm}
            onClick={() => onConfirm({ slots: affected, toClass, sendEmail, note: note.trim() })}
            className={`px-4 min-h-[44px] rounded-lg text-sm font-semibold text-white inline-flex items-center gap-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1 disabled:bg-surface-300 disabled:cursor-not-allowed ${isRemove ? 'bg-red-600 hover:bg-red-700 focus-visible:ring-red-500' : 'bg-brand-600 hover:bg-brand-700 focus-visible:ring-brand-500'}`}>
            {busy && <Loader2 size={16} className="animate-spin" aria-hidden="true" />}
            {isRemove ? `Remove ${n} hour${n === 1 ? '' : 's'}` : `Move ${n} hour${n === 1 ? '' : 's'}`}
          </button>
        </div>
      </div>
    </div>
  )
}

/**
 * Admin Signup → "This student's week". Shows, for the week of the
 * date chosen in the form: the overall check / X (same engine and numbers as
 * the Dashboard and the student's own class tiles), a count per class, whether
 * sign-up is still open, and their sign-ups as merged blocks. Refreshes live
 * (and therefore right after "Sign Up Student"), and announces the new count.
 *
 * "Edit sign-ups" turns the blocks into individual hours with checkboxes.
 * Picked hours can be REMOVED or MOVED TO ANOTHER CLASS (the fix for hours
 * filed under the wrong class — one UPDATE, the time doesn't change). Both go
 * through StudentWeekActionDialog, always audit, and can email the student
 * (send-schedule-change-email). Off by default: the panel opens read-only.
 */
function StudentWeekPanel({ student, dateStr }) {
  const email = student?.email || ''
  const classes = student?.classes || ''
  const firstName = student?.firstName || ''
  const lastName = student?.lastName || ''
  // Key on the WEEK, not the day — picking another day in the same week must not refetch
  const mondayKey = useMemo(() => (dateStr ? weekRangeOf(dateStr).monday : null), [dateStr])

  const [week, setWeek] = useState(null)      // { mondayKey, status, blocks, email }
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const seq = useRef(0)

  // Editing
  const { cancelStudentSignups, changeSignupClass, notifyScheduleChange, saving: editSaving } = useInstructorSignup()
  const [editing, setEditing] = useState(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [action, setAction] = useState(null)   // 'remove' | 'class' | null
  const [working, setWorking] = useState(false)
  const classOptions = useMemo(() => classes.split(',').map(c => c.trim()).filter(Boolean), [classes])
  // Another student or another week: leave edit mode, drop the selection
  useEffect(() => { setEditing(false); setSelectedIds(new Set()); setAction(null) }, [email, mondayKey])

  const load = useCallback(async () => {
    // The form blanks its date for a moment after a sign-up to refresh slots;
    // keep what is on screen rather than flashing empty.
    if (!email || !mondayKey) return
    const id = ++seq.current
    setLoading(true)
    try {
      const result = await fetchStudentWeek({ student: { email, classes, firstName, lastName }, dateStr: mondayKey })
      if (id === seq.current) { setWeek({ ...result, email }); setFailed(false) }
    } catch (err) {
      console.error('[LabSignup] student week load failed (keeping last result):', err)
      if (id === seq.current) setFailed(true)
    }
    if (id === seq.current) setLoading(false)
  }, [email, classes, firstName, lastName, mondayKey])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    if (!email) return undefined
    let timer = null
    const schedule = () => { clearTimeout(timer); timer = setTimeout(load, 400) }
    const stop = subscribeWithReconnect('admin-signup-student-week', ch => ch
      .on('postgres_changes', { event: '*', schema: 'public', table: 'lab_signup' }, schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'lab_signup_requests' }, schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'time_clock' }, schedule)   // All Done markers
      .on('postgres_changes', { event: '*', schema: 'public', table: 'lab_calendar' }, schedule)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'absence_requests' }, schedule)
    , { tag: 'LabSignup', onReconnect: schedule })
    return () => { clearTimeout(timer); stop() }
  }, [email, load])

  if (!student) return null

  // Never show one student's numbers under another's name while a switch is loading
  const current = week && week.email === email && week.mondayKey === mondayKey ? week : null
  const status = current?.status || null
  const owes = !!status && status.required > 0
  const win = mondayKey ? describeSignupWindow(mondayKey) : null
  const headingId = 'admin-student-week-heading'

  const byDay = []
  ;(current?.blocks || []).forEach(b => {
    const last = byDay[byDay.length - 1]
    if (last && last.date === b.date) last.blocks.push(b)
    else byDay.push({ date: b.date, blocks: [b] })
  })
  const totalHours = (current?.blocks || []).reduce((n, b) => n + b.hours, 0)

  // Every individual hour on screen; the selection only ever counts hours that still exist
  const allSlots = (current?.blocks || []).flatMap(b => b.slots || [])
  const selectedSlots = allSlots.filter(sl => selectedIds.has(sl.id))
  const selCount = selectedSlots.length
  const toggleSlot = (id) => setSelectedIds(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  const allSelected = allSlots.length > 0 && selCount === allSlots.length

  const runAction = async ({ slots, toClass, sendEmail, note }) => {
    setWorking(true)
    try {
      const result = action === 'remove'
        ? await cancelStudentSignups(student, slots)
        : await changeSignupClass(student, slots, toClass)
      if (!result.success) return
      setAction(null)
      setSelectedIds(new Set())

      // Fresh numbers — for the panel, and for the "where that leaves you" line
      let after = null
      try {
        after = await fetchStudentWeek({ student: { email, classes, firstName, lastName }, dateStr: mondayKey })
        seq.current++
        setWeek({ ...after, email }); setFailed(false)
      } catch (err) {
        console.error('[LabSignup] student week reload after edit failed:', err)
      }

      if (sendEmail && result.changed.length > 0) {
        const weekLabel = formatWeekLabel(mondayKey)
        const sentence = after?.status && after.status.required > 0 ? describeWeekStatus(after.status).long : ''
        await notifyScheduleChange({
          student,
          weekLabel,
          note,
          statusLine: sentence.replace(' this week.', ` for the week of ${weekLabel}.`),
          changes: result.changed.map(sl => (action === 'remove'
            ? { type: 'removed', signupId: sl.id, date: sl.date, startTime: sl.start, endTime: sl.end, classId: sl.classId, isMakeup: sl.isMakeup }
            : { type: 'class_changed', signupId: sl.id, date: sl.date, startTime: sl.start, endTime: sl.end, fromClassId: sl.classId, toClassId: sl.toClassId })),
        })
      }
    } finally {
      setWorking(false)
    }
  }

  return (
    <section aria-labelledby={headingId} className="border border-surface-200 rounded-lg overflow-hidden">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5 bg-surface-50 border-b border-surface-200">
        <h4 id={headingId} className="text-xs font-semibold text-surface-900">
          {firstName || 'This student'}’s week{mondayKey ? ` · ${formatWeekLabel(mondayKey)}` : ''}
        </h4>
        {win?.text && (
          <span className="text-[11px] font-medium text-surface-600">{win.text}</span>
        )}
        {loading && <Loader2 size={14} className="animate-spin text-surface-500" aria-hidden="true" />}
        {current && allSlots.length > 0 && (
          <button type="button" aria-pressed={editing}
            onClick={() => { setEditing(v => !v); setSelectedIds(new Set()) }}
            className={`ml-auto px-3 min-h-[44px] rounded-lg text-xs font-semibold border focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${editing ? 'bg-brand-600 text-white border-brand-600' : 'bg-white text-surface-700 border-surface-200 hover:bg-surface-50'}`}>
            {editing ? 'Done editing' : 'Edit sign-ups'}
          </button>
        )}
      </div>

      <div className="p-3 space-y-3">
        {/* Overall + per class. role=status so the new count is announced after a sign-up. */}
        <div role="status" className="text-xs text-surface-700">
          {!current && loading && <span>Loading this student’s week…</span>}
          {!current && !loading && failed && <span className="text-red-700">Could not load this student’s week. The sign-up form below still works.</span>}
          {current && !owes && (
            <span>No lab hours are required of {firstName || 'this student'} this week{totalHours > 0 ? `, and they have ${totalHours} hour${totalHours === 1 ? '' : 's'} signed up` : ''}.</span>
          )}
          {current && owes && (
            <div className="flex flex-wrap items-center gap-2">
              <span className={`inline-flex items-center gap-1 font-semibold ${status.met ? 'text-emerald-700' : 'text-red-700'}`}>
                {status.met
                  ? <CheckCircle2 size={16} aria-hidden="true" />
                  : <XCircle size={16} aria-hidden="true" />}
                <span aria-hidden="true">
                  {status.allDone
                    ? <>All Done {formatDayShort(status.allDoneDate)}</>
                    : <>{formatHoursShort(status.counted)}/{formatHoursShort(status.required)} {status.met ? 'met' : 'short'}</>}
                </span>
                <span className="sr-only">{describeWeekStatus(status).long}</span>
              </span>
              {status.allDone && (
                <span className="text-surface-700">
                  An instructor confirmed the week complete; the swipe cancelled the rest of that week's sign-ups.
                </span>
              )}
              {status.requestPending && (
                <span className="px-1.5 py-0.5 rounded bg-brand-50 text-brand-800 text-[11px] font-semibold">Request pending</span>
              )}
              <ul className="flex flex-wrap gap-1.5" aria-label="Hours by class">
                {status.perClass.filter(c => c.required > 0 || c.signed > 0).map(c => (
                  <li key={c.classId || c.courseId}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium ${c.met ? 'border-emerald-200 bg-emerald-50 text-emerald-800' : 'border-red-200 bg-red-50 text-red-800'}`}>
                    {c.met ? <CheckCircle2 size={12} aria-hidden="true" /> : <XCircle size={12} aria-hidden="true" />}
                    <span>{c.courseId || c.classId} {formatHoursShort(c.signed)}/{formatHoursShort(c.required)}</span>
                    {c.makeup > 0 && <span className="font-normal">(incl. {formatHoursShort(c.makeup)} make-up)</span>}
                    <span className="sr-only">{c.met ? ', met' : ', short'}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        {/* Edit mode: every hour on its own, with a checkbox */}
        {current && editing && allSlots.length > 0 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <button type="button"
                onClick={() => setSelectedIds(allSelected ? new Set() : new Set(allSlots.map(sl => sl.id)))}
                className="px-3 min-h-[44px] rounded-lg text-xs font-medium border border-surface-200 bg-white text-surface-700 hover:bg-surface-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                {allSelected ? 'Clear selection' : `Select all ${allSlots.length} hours`}
              </button>
              <span role="status" className="text-xs text-surface-700">
                {selCount === 0 ? 'Pick the hours to change.' : `${selCount} hour${selCount === 1 ? '' : 's'} selected.`}
              </span>
            </div>
            <fieldset className="border border-surface-100 rounded-md divide-y divide-surface-100">
              <legend className="sr-only">{firstName || 'This student'}’s sign-ups for the week of {formatWeekLabel(mondayKey)}, one hour each</legend>
              {byDay.map(day => (
                <div key={day.date} className="px-2.5 py-1.5">
                  <p className="text-xs font-semibold text-surface-900 pt-1">{formatShortDay(day.date)}</p>
                  {day.blocks.flatMap(b => b.slots).map(sl => (
                    <label key={sl.id} className="flex items-center gap-2.5 min-h-[44px] text-xs text-surface-800 cursor-pointer">
                      <input type="checkbox" checked={selectedIds.has(sl.id)} onChange={() => toggleSlot(sl.id)}
                        className="w-5 h-5 rounded border-surface-300 text-brand-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1" />
                      <span>
                        <span className="sr-only">{formatShortDay(sl.date)}, </span>
                        {formatHour(parseInt(sl.start, 10))} – {formatHour(parseInt(sl.end, 10))}
                        <span className="text-surface-600"> · {sl.classId || 'no class'}{sl.isMakeup ? ' · make-up' : ''}</span>
                      </span>
                    </label>
                  ))}
                </div>
              ))}
            </fieldset>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={selCount === 0 || working || editSaving} onClick={() => setAction('class')}
                className="px-3 min-h-[44px] rounded-lg text-xs font-semibold bg-brand-600 text-white hover:bg-brand-700 disabled:bg-surface-300 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                Change class…
              </button>
              <button type="button" disabled={selCount === 0 || working || editSaving} onClick={() => setAction('remove')}
                className="px-3 min-h-[44px] rounded-lg text-xs font-semibold bg-red-600 text-white hover:bg-red-700 disabled:bg-surface-300 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-1 inline-flex items-center gap-1.5">
                <Trash2 size={14} aria-hidden="true" /> Remove…
              </button>
            </div>
          </div>
        )}

        {action && selCount > 0 && (
          <StudentWeekActionDialog
            mode={action}
            student={student}
            slots={selectedSlots}
            classOptions={classOptions}
            busy={working || editSaving}
            onConfirm={runAction}
            onClose={() => { if (!working) setAction(null) }}
          />
        )}

        {/* Their sign-ups, merged into blocks */}
        {current && !editing && (
          byDay.length === 0 ? (
            <p className="text-xs text-surface-600">Nothing signed up this week.</p>
          ) : (
            <ul className="text-xs text-surface-800 divide-y divide-surface-100 border border-surface-100 rounded-md" aria-label={`Sign-ups for the week of ${formatWeekLabel(mondayKey)}`}>
              {byDay.map(day => (
                <li key={day.date} className="flex flex-wrap gap-x-3 gap-y-0.5 px-2.5 py-2">
                  <span className="font-semibold w-20 flex-shrink-0">{formatShortDay(day.date)}</span>
                  <span className="flex flex-wrap gap-x-3 gap-y-0.5">
                    {day.blocks.map((b, i) => (
                      <span key={i}>
                        {formatHour(parseInt(b.start, 10))} – {formatHour(parseInt(b.end, 10))}
                        <span className="text-surface-600"> · {b.classId || 'no class'} · {b.hours} hr{b.hours === 1 ? '' : 's'}{b.isMakeup ? ' · make-up' : ''}</span>
                      </span>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
          )
        )}
      </div>
    </section>
  )
}

// Admin Sign Up can book outside the day's lab hours (e.g. a meeting after
// class). Students can never book these — their grid only offers the lab
// calendar's open hours. Slots are 1 hour: 7 AM is the first start, 8 PM the
// last (ends 9 PM). Only on days the lab calendar marks Open.
const INSTRUCTOR_FIRST_HOUR = 7
const INSTRUCTOR_LAST_END_HOUR = 21

function AdminSignupTab({ preset = null }) {
  const { students, loading: studentsLoading } = useStudentsList()
  const { signUpStudent, saving } = useInstructorSignup()

  const [selectedStudent, setSelectedStudent] = useState(null)
  const [selectedClass, setSelectedClass] = useState('')
  const [dateStr, setDateStr] = useState(formatDateKey(new Date()))

  // Pre-fill from the Dashboard's "Short This Week" list (see LabSignupPage).
  // Applied ONCE, after the student list has loaded, so it never fights the
  // instructor's own choices afterwards. Nothing is saved — this only fills
  // the form; the instructor still picks a slot and presses Sign Up Student.
  const presetApplied = useRef(false)
  const [presetNote, setPresetNote] = useState(null) // { found, name, note, weekLabel }
  useEffect(() => {
    if (!preset || presetApplied.current || studentsLoading) return
    presetApplied.current = true
    const want = String(preset.email || '').toLowerCase().trim()
    const match = students.find(st => String(st.email || '').toLowerCase().trim() === want) || null
    if (match) {
      setSelectedStudent(match)
      const theirs = (match.classes || '').split(',').map(c => c.trim()).filter(Boolean)
      setSelectedClass(preset.classId && theirs.includes(preset.classId) ? preset.classId : '')
      if (/^\d{4}-\d{2}-\d{2}$/.test(preset.date || '')) setDateStr(preset.date)
    }
    setPresetNote({ found: !!match, name: preset.name || preset.email || 'this student', note: preset.note || '', weekLabel: preset.weekLabel || '' })
  }, [preset, students, studentsLoading])
  const [slots, setSlots] = useState([]) // [{ hour, display, available, maxStudents, kind: 'lab'|'lunch'|'after' }]
  const [dayClosed, setDayClosed] = useState(false)
  const [selectedSlot, setSelectedSlot] = useState('')
  const [loadingSlots, setLoadingSlots] = useState(false)
  const labSlots = useMemo(() => slots.filter(s => s.kind !== 'after'), [slots])
  const afterSlots = useMemo(() => slots.filter(s => s.kind === 'after'), [slots])
  const selectedSlotInfo = useMemo(() => slots.find(s => String(s.hour) === String(selectedSlot)) || null, [slots, selectedSlot])

  // Get student's classes when selected
  const studentClasses = useMemo(() => {
    if (!selectedStudent) return []
    return (selectedStudent.classes || '').split(',').map(c => c.trim()).filter(Boolean)
  }, [selectedStudent])

  // Load available slots when date changes
  useEffect(() => {
    if (!dateStr) return
    async function load() {
      setLoadingSlots(true)
      const targetDate = new Date(dateStr + 'T12:00:00')
      const dateKey = formatDateKey(targetDate)

      try {
        // Get calendar config
        const calData = mustData(await supabase
          .from('lab_calendar')
          .select('*')
          .eq('date', targetDate.toISOString())
          .maybeSingle(), 'lab_calendar')

        if (!calData || calData.status !== 'Open') {
          setDayClosed(true)
          setSlots([])
          setSelectedSlot('')
          setLoadingSlots(false)
          return
        }
        setDayClosed(false)

        const startH = getHourFromTime(calData.start_time) ?? 8
        const endH = getHourFromTime(calData.end_time) ?? 16
        const lunchH = parseLunch(calData.lunch_hour)   // 11.5 = 11:30 lunch
        const maxStudents = calData.max_students || 24

        // Get existing signup counts — required: a failed read would show every
        // slot as fully available and allow an over-capacity signup.
        const signupData = mustData(await supabase
          .from('lab_signup')
          .select('start_time')
          .eq('date', targetDate.toISOString())
          .neq('status', 'Cancelled'), 'lab_signup')

        const counts = {}
        ;(signupData || []).forEach(s => {
          const hr = getHourFromTime(s.start_time)
          if (hr !== null) counts[hr] = (counts[hr] || 0) + 1
        })

        // Lab hours (including lunch — instructors can book it, as students
        // already can on their grid) plus instructor-only hours before the
        // lab opens / after it closes. Capacity applies to every hour.
        const available = []
        const firstH = Math.min(INSTRUCTOR_FIRST_HOUR, startH)
        const lastEnd = Math.max(INSTRUCTOR_LAST_END_HOUR, endH)
        for (let h = firstH; h < lastEnd; h++) {
          const inLab = h >= startH && h < endH
          const kind = !inLab ? 'after' : lunchOverlapsHour(lunchH, h) ? 'lunch' : 'lab'
          const count = counts[h] || 0
          if (count < maxStudents) {
            available.push({ hour: h, display: formatHour(h), available: maxStudents - count, maxStudents, kind,
              lunchRange: kind === 'lunch' ? formatLunchRange(lunchH) : '' })
          }
        }
        setSlots(available)
        // Keep the picked hour only if it is still offered on the new date
        setSelectedSlot(prev => (prev !== '' && !available.some(a => String(a.hour) === String(prev)) ? '' : prev))
      } catch (err) {
        console.error('[LabSignup] slot availability load failed:', err)
        toast.error('Could not load available slots. Please try again.')
        setSlots([])
        setDayClosed(false)
      }
      setLoadingSlots(false)
    }
    load()
  }, [dateStr])

  const handleSignup = async () => {
    if (!selectedStudent || !selectedSlot || !dateStr) return
    const result = await signUpStudent(selectedStudent, dateStr, selectedSlot, selectedClass, { kind: selectedSlotInfo?.kind || 'lab' })
    if (result.success) {
      setSelectedSlot('')
      // Refresh slots
      setDateStr('')
      setTimeout(() => setDateStr(dateStr), 100)
    }
  }

  return (
    <div className="bg-white rounded-xl border border-surface-200 overflow-hidden">
      <div className="px-4 py-3 border-b border-surface-200">
        <h3 className="text-sm font-semibold text-surface-900">Sign Up Student</h3>
      </div>

      <div className="p-4 space-y-4">
        {/* Warning */}
        <div className="flex items-start gap-3 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-700">
          <Info size={16} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
          <span>This bypasses the Sunday midnight deadline. Use when a student needs to sign up after the deadline has passed. You can also book the lunch hour, or a time outside lab hours (7 AM – 9 PM on open lab days) — for example a meeting after class. Students can't book times outside lab hours themselves.</span>
        </div>

        {/* Opened from the Dashboard's "Short This Week" list */}
        {presetNote && (
          <div role="status" className="flex items-start gap-3 p-3 bg-brand-50 border border-brand-200 rounded-lg text-xs text-surface-800">
            <Info size={16} className="flex-shrink-0 mt-0.5 text-brand-600" aria-hidden="true" />
            <span>
              {presetNote.found
                ? <><strong>{presetNote.name}</strong>{presetNote.weekLabel ? ` · week of ${presetNote.weekLabel}` : ''}. {presetNote.note} Student{selectedClass ? ', class' : ''} and date are filled in below — pick a time slot to sign them up.</>
                : <><strong>{presetNote.name}</strong> is not in the student list below (Time Clock Only and archived users are left out), so nothing was filled in.</>}
            </span>
          </div>
        )}

        {/* Student */}
        <label className="block text-xs font-medium text-surface-600">
          Student
          <select
            value={selectedStudent?.userId || ''}
            onChange={e => {
              const s = students.find(st => st.userId === e.target.value)
              setSelectedStudent(s || null)
              setSelectedClass('')
            }}
            className="mt-1 w-full px-3 py-2.5 border border-surface-200 rounded-lg text-sm"
          >
            <option value="">— Select Student —</option>
            {students.map(s => (
              <option key={s.userId} value={s.userId}>{s.displayName}</option>
            ))}
          </select>
        </label>

        {/* This student's week — follows the Date field below */}
        {selectedStudent && <StudentWeekPanel student={selectedStudent} dateStr={dateStr} />}

        {/* Class */}
        <label className="block text-xs font-medium text-surface-600">
          Class
          <select
            value={selectedClass}
            onChange={e => setSelectedClass(e.target.value)}
            disabled={!selectedStudent}
            className="mt-1 w-full px-3 py-2.5 border border-surface-200 rounded-lg text-sm disabled:bg-surface-50 disabled:text-surface-400"
          >
            <option value="">{selectedStudent ? '— Select Class —' : '— Select Student First —'}</option>
            {studentClasses.map(c => (
              <option key={c} value={c}>{c}</option>
            ))}
          </select>
        </label>

        {/* Date */}
        <label className="block text-xs font-medium text-surface-600">
          Date
          <input type="date" value={dateStr} onChange={e => setDateStr(e.target.value)}
            className="mt-1 w-full px-3 py-2.5 border border-surface-200 rounded-lg text-sm" />
        </label>

        {/* Time Slot */}
        <label className="block text-xs font-medium text-surface-600">
          Time Slot
          <select
            value={selectedSlot}
            onChange={e => setSelectedSlot(e.target.value)}
            disabled={loadingSlots || slots.length === 0}
            className="mt-1 w-full px-3 py-2.5 border border-surface-200 rounded-lg text-sm disabled:bg-surface-50 disabled:text-surface-400"
          >
            <option value="">{loadingSlots ? 'Loading...' : !dateStr ? '— Select Date First —' : dayClosed ? '— Lab closed this day —' : slots.length === 0 ? '— No open slots —' : '— Select Slot —'}</option>
            {labSlots.length > 0 && (
              <optgroup label="Lab hours">
                {labSlots.map(s => (
                  <option key={s.hour} value={s.hour}>{s.display}{s.kind === 'lunch' ? ' — Lunch' : ''} ({s.available} available)</option>
                ))}
              </optgroup>
            )}
            {afterSlots.length > 0 && (
              <optgroup label="Outside lab hours (instructor only)">
                {afterSlots.map(s => (
                  <option key={s.hour} value={s.hour}>{s.display} — outside lab hours ({s.available} available)</option>
                ))}
              </optgroup>
            )}
          </select>
        </label>

        {/* Screen-reader summary of the slot list after a date change */}
        <p role="status" aria-live="polite" className="sr-only">
          {loadingSlots ? '' : !dateStr ? '' : dayClosed
            ? 'The lab is closed this day. No time slots are available.'
            : `${slots.length} time slot${slots.length === 1 ? '' : 's'} available${afterSlots.length ? `, including ${afterSlots.length} outside lab hours` : ''}.`}
        </p>

        {selectedSlotInfo && selectedSlotInfo.kind !== 'lab' && (
          <p className="flex items-start gap-2 text-xs text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-lg p-2.5">
            <Info size={14} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              {selectedSlotInfo.kind === 'lunch'
                ? `Lunch is ${selectedSlotInfo.lunchRange || 'during this hour'} — the instructor on duty may be on break.`
                : `This time is outside lab hours. It will show on the student's sign-up grid${selectedClass ? ` and count toward ${selectedClass}` : ' but, with no class picked, will not count toward any class'}.`}
            </span>
          </p>
        )}

        {/* Submit */}
        <button
          onClick={handleSignup}
          disabled={saving || !selectedStudent || !selectedSlot || !dateStr}
          className="w-full py-3 bg-emerald-500 text-white font-semibold rounded-lg hover:bg-emerald-600 disabled:bg-surface-300 disabled:cursor-not-allowed transition-colors min-h-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
        >
          {saving ? <Loader2 size={16} className="animate-spin mx-auto" aria-hidden="true" /> : 'Sign Up Student'}
        </button>
      </div>
    </div>
  )
}
