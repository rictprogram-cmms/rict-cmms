/**
 * RICT CMMS — Settings Page (rewritten for visual consistency + auto-save)
 *
 * Major changes from previous version:
 *   • Unified card pattern (settings.css) — no more inline style={{}} blocks
 *   • Status pills + left-border accents replace full-width colored banners
 *   • Auto-save with 800ms debounce + per-field "✓ Saved" indicator
 *   • Expanded "Show details" disclosures on every setting
 *   • Find-a-setting search box at top of page (cross-tab jump)
 *   • Tab bar groups: Operations | Lookups | Academic
 *   • WCAG 2.1 AA throughout: <label htmlFor>, aria-pressed, aria-live, focus rings
 *   • Confirmation modals use the shared useDialogA11y hook
 *
 * Functional preservation (verified):
 *   • Lab Access Mode confirm-then-toggle + audit log + PM auto-pause sync
 *   • Instructor Away Mode toggle + return time + audit log
 *   • Dashboard defaults (Day View, Temp Access)
 *   • All Done reminder editor (tab formerly "Weekly Labs" — tracker retired 2026-09, labs in D2L)
 *   • WOC Ratio 7-knob editor + reset-to-default
 *   • General settings auto-grouping by category (with skip list)
 *   • lab_visible_days custom day picker
 *   • All 5 CRUD lookup-table sections
 *   • Classes section: form + week preview + enrollment modal + duplicate modal
 *   • Realtime sync, audit log, permissions guard
 *
 * File: src/pages/SettingsPage.jsx
 */

import { useState, useMemo, useEffect, useLayoutEffect, useCallback, useRef, useId, Fragment } from 'react'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
import { useDialogA11y } from '@/hooks/useDialogA11y'
import { useLabVisibleDays, weekEndDayName } from '@/hooks/useLabDays'
import { supabase } from '@/lib/supabase'
import { mustData } from '@/lib/supabaseData'
import { subscribeWithReconnect } from '@/lib/supabaseRealtime'
import {
  useSettings, useSettingsActions, useCategories, useCategoryActions,
  useAssetLocations, useAssetLocationActions, useInventoryLocations, useInventoryLocationActions,
  useVendorsList, useVendorActions, useWOStatuses, useWOStatusActions,
  useClasses, useClassActions,
  useWeeklyReminders, useWeeklyReminderActions,
  useStudentsInClass,
} from '@/hooks/useSettings'
import {
  Settings, Save, Plus, Trash2, Edit3, X, Loader2, CheckCircle2,
  Tag, MapPin, Box, Truck, ClipboardList, GraduationCap, Sliders,
  Users, Calendar, Clock, BookOpen, ChevronRight, Search, UserPlus, UserCircle,
  AlertCircle, RotateCcw, Copy, EyeOff, Eye, MoonStar, Sun, AlertTriangle,
  LayoutDashboard, FlaskConical, MessageSquare, Target, Info, Check,
  History, Globe, FileSearch, Archive, ArchiveRestore, Wrench, UserMinus, HelpCircle,
  Monitor, RefreshCw, PauseCircle,
} from 'lucide-react'
import {
  AWAY_SETTING_KEYS, readAwaySettings, awayState, isAwayExpired,
  awayReturnLabel, awayUntilForPreset, fakeUtcLabel,
} from '@/lib/helpAvailability'
import {
  useMaintenanceWindow, formatMaintenanceDateTime,
  fakeUtcToInputValue, inputValueToFakeUtc, DEFAULT_NOTICE_DAYS,
} from '@/hooks/useMaintenanceWindow'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import WeeklyReminderHistoryModal from '@/components/WeeklyReminderHistoryModal'
import toast from 'react-hot-toast'
import ConfirmDialog from '@/components/ConfirmDialog'
import KioskDisplayStatus from '@/components/KioskDisplayStatus'
import { isSuperAdminEmail } from '@/lib/superAdmin'
import { DELIVERY_OPTIONS, DEFAULT_DELIVERY, normalizeDelivery, computeRequiredHours, explainRequiredHours } from '@/lib/classDelivery'
import { useAcademicTerms, useTermActions } from '@/hooks/useAcademicTerms'
import { useEnrollmentCounts, useEnrollmentActions } from '@/hooks/useEnrollments'
import { useArchiveInfo, archiveReasonLabel } from '@/hooks/useUsers'
import { RUNS, RUNS_SHORT, datesForRuns, calendarFromTerm, classMatchesTerm, inferRuns, needsNextTerm, suggestNextTerm, sortTerms, fmtDate as fmtTermDate, fmtShort as fmtTermShort, parseTermName, semesterOptions } from '@/lib/academicTerms'

// ═══════════════════════════════════════════════════════════════════════════════
// SETTING METADATA — every visible setting gets a label, helper text, type, and
// optional richer "details" block surfaced via a <details> disclosure.
// ═══════════════════════════════════════════════════════════════════════════════

const SETTING_META = {
  // ── Help requests ──
  help_server_rules: {
    label: 'Help Request Rules (server check)',
    type: 'custom', category: 'System',
    desc: 'The database refuses help requests when the lab is closed, at lunch, during a closure, while help is paused, or when the student is not clocked in.',
    details: {
      what: 'A second, server-side check of the same rules the help button follows.',
      where: 'Every new student help request.',
      effect: 'Off turns only the server check off (use it if requests are being refused by mistake). The help button still locks on its own schedule.',
    },
  },
  // ── Work Orders ──
  priority_low_days: {
    label: 'Low Priority — Default Due Days',
    type: 'number', category: 'Work Orders',
    desc: 'How many days a Low priority work order is due in by default.',
    details: {
      what: 'Sets the default due date offset (days from creation) for new Low priority work orders.',
      where: 'Used when creating a new Work Order on the Work Orders page or when a request is approved.',
      effect: 'Larger values give more lead time. Typical values: 7 to 14 days.',
    },
  },
  priority_medium_days: {
    label: 'Medium Priority — Default Due Days',
    type: 'number', category: 'Work Orders',
    desc: 'How many days a Medium priority work order is due in by default.',
    details: {
      what: 'Sets the default due date offset (days from creation) for new Medium priority work orders.',
      where: 'Used when creating a new Work Order on the Work Orders page or when a request is approved.',
      effect: 'Typical values: 3 to 7 days.',
    },
  },
  priority_high_days: {
    label: 'High Priority — Default Due Days',
    type: 'number', category: 'Work Orders',
    desc: 'How many days a High priority work order is due in by default.',
    details: {
      what: 'Sets the default due date offset (days from creation) for new High priority work orders.',
      where: 'Used when creating a new Work Order on the Work Orders page or when a request is approved.',
      effect: 'Typical values: 1 to 3 days. High priority should be tight.',
    },
  },
  time_increment: {
    label: 'Work Log Time Increment (minutes)',
    type: 'number', category: 'Work Orders',
    desc: 'Step size for the minutes selector when adding a work log entry.',
    details: {
      what: 'Controls the granularity of the minutes dropdown when logging time on a Work Order.',
      where: 'Work Order detail modal → "Add Work Log" form.',
      effect: 'Smaller values (5, 10) give finer control. Larger values (15, 30) make logging faster.',
    },
  },
  default_work_time: {
    label: 'Default Work Log Time (minutes)',
    type: 'number', category: 'Work Orders',
    desc: 'Time pre-filled when adding a new work log entry.',
    details: {
      what: 'Pre-populates the minutes field when opening the work log form on a Work Order.',
      where: 'Work Order detail modal → "Add Work Log" form.',
      effect: 'Set to your most common log duration to reduce typing.',
    },
  },
  wo_close_summary_email: {
    label: 'Weekly Close Summary Email',
    type: 'email', category: 'Work Orders',
    desc: 'Shared inbox that gets one digest every Friday at 4 PM listing every work order closed that week, with each work log. Leave blank to turn it off.',
    details: {
      what: 'Address that receives the automatic weekly digest: a summary of each closed work order (equipment, priority, who, when, hours, closing notes) plus its complete work log, with a "Check" flag on any work order whose log is missing, has blank descriptions, zero-hour entries, or hours that do not add up.',
      where: 'Sent by a scheduled database job (pg_cron) that calls the send-wo-weekly-summary Edge Function. Nothing is sent in a week with no closed work orders.',
      effect: 'Normally RICT@sctcc.edu, the instructors\' shared inbox. One address only. A blank value turns the digest off; the schedule itself (Fridays 4:00 PM) is set in the database, not here.',
    },
  },
  wo_due_reminder_days: {
    label: 'Due Date Reminder — Days Before',
    type: 'number', category: 'Work Orders',
    desc: 'Students assigned to an open work order get one email and one bell notification when it is this many days (or fewer) from its due date. Set to 0 to turn reminders off.',
    details: {
      what: 'Every morning at 7:00 AM, each student assigned to an open work order due within this many days gets one email listing those work orders, plus a bell notification (and a phone push if they have push turned on). Each student is reminded once per work order; if the due date is moved, they are reminded again for the new date.',
      where: 'Sent by a scheduled database job (pg_cron) that calls the send-wo-due-reminders Edge Function. Work orders created with less lead time than this (High priority, Weekly PMs) are reminded on the next morning\'s run. Daily PMs, unassigned and overdue work orders, and instructors are skipped.',
      effect: 'Default 7. A larger number reminds students earlier. 0 or blank turns reminders off; the 7:00 AM time is set in the database, not here.',
    },
  },

  // ── Notifications ──
  // Note: notification_email was retired in the audit pass — outbound emails
  // are addressed per-user (the Edge Function reads `to` from the request
  // payload, not from a global setting).
  // ── TV Display ──
  tv_rotation_seconds: {
    label: 'TV Slide Rotation (seconds)',
    type: 'number', category: 'TV Display',
    desc: 'How long each TV display panel (Open Work Orders and each slide) stays on screen.',
    details: {
      what: 'Global dwell time for the TV display left-panel rotation. The Open Work Orders panel and every slide use this unless a slide sets its own "Seconds On Screen" override.',
      where: 'TV Display page (/tv-display). Slides are managed on the Announcements page → TV Slides tab.',
      effect: 'Typical values: 15 to 45 seconds. With no active slides the TV does not rotate at all. Changes reach the TVs within seconds — no kiosk reboot needed. Instructor Away Mode pins the display to Open Work Orders and pauses rotation.',
    },
  },

  notif_poll_interval: {
    label: 'Notification Poll Interval (seconds)',
    type: 'number', category: 'Notifications',
    desc: 'How often the bell icon checks for new notifications. 0 disables polling.',
    details: {
      what: 'Polling cadence for the in-app notification bell.',
      where: 'NotificationBell component (top-right of every page).',
      effect: 'Realtime is primary; polling is a backup. 30 is a good default. 0 turns it off entirely.',
    },
  },

  // ── Printing ──
  label_width_inches: {
    label: 'Label Width (inches)',
    type: 'number', category: 'Printing',
    desc: 'Physical label width for the Zebra ZT230 printer.',
    details: {
      what: 'Width dimension passed to the asset and inventory label print templates.',
      where: 'Asset/inventory label printing routines (Inventory → Print Labels, Assets → Print Labels).',
      effect: 'Must match the actual labels loaded in the printer or output will be cropped. The QR code, image area, and text sizes inside each label scale proportionally — change the outer dimensions and the inner layout adapts automatically.',
    },
  },
  label_height_inches: {
    label: 'Label Height (inches)',
    type: 'number', category: 'Printing',
    desc: 'Physical label height for the Zebra ZT230 printer.',
    details: {
      what: 'Height dimension passed to the asset and inventory label print templates.',
      where: 'Asset/inventory label printing routines (Inventory → Print Labels, Assets → Print Labels).',
      effect: 'Must match the actual labels loaded in the printer or output will be cropped. The QR code, image area, and text sizes inside each label scale proportionally — change the outer dimensions and the inner layout adapts automatically.',
    },
  },

  // ── Metrics (TV display) ──
  // Note: metrics_start_hour / metrics_end_hour / metrics_refresh_interval
  // were retired in the audit pass. They were a holdover from the pre-Supabase
  // era when the TV Display had to throttle polling. With realtime updates
  // these are no longer needed — TVDisplayPage.jsx uses fixed intervals plus
  // a midnight auto-refresh and reacts to realtime changes directly.

  // ── Lab Signup ──
  lab_visible_days: {
    label: 'Lab Open Days',
    type: 'custom', category: 'Lab Signup',
    desc: 'Days of the week the lab is open.',
    details: {
      what: 'Controls which weekdays the lab is treated as open across the whole app.',
      where: 'Lab Signup grid, Equipment Scheduling grid, Weekly Lab Tracker week ranges, Classes-tab week preview, and WOC Ratio school days.',
      effect: 'Closed days are hidden from signup/scheduling grids; tracker weeks run Monday through the last open day; WOC Ratio counts only open days as school days. Sun=0, Mon=1, …, Sat=6. Updated each semester as the lab schedule changes.',
    },
  },
  finals_required_hours: {
    label: 'Finals Week — Required Hours per Class',
    type: 'number', category: 'Lab Signup',
    desc: 'Lab hours a student needs during finals week to take the exam.',
    details: {
      what: 'Flat weekly requirement that replaces the class\'s normal required hours during its finals week (finals_start–finals_end on the class).',
      where: 'Lab Signup class tiles, Time Cards, Dashboard, Attendance Reports, and lab-signup notifications.',
      effect: 'Default 2. Closed-day proration does not apply to finals week; approved-request make-up hours still add on top.',
    },
  },
  lab_signup_lead_days: {
    label: 'Lab Signup — Days Before Class Starts',
    type: 'number', category: 'Lab Signup',
    desc: 'How many days before a class starts students can begin signing up for its lab hours.',
    details: {
      what: 'A class appears on a student\'s Lab Signup page this many days before the class\'s start date.',
      where: 'Lab Signup page (students and Work Study).',
      effect: 'Default 14. Use a whole number from 0 (the day class starts) to 120. Blank or invalid values use 14. Example: 14 days before a January 11 start is December 28. Days must still be set to Open on the Lab Calendar, and the Sunday sign-up deadline does not change. Students see a new value the next time they open the page.',
    },
  },
  lab_weeks_to_display: {
    label: 'Lab Signup — Weeks to Show',
    type: 'number', category: 'Lab Signup',
    desc: 'Number of upcoming weeks displayed on the Lab Signup page.',
    details: {
      what: 'How many forward weeks the Lab Signup grid renders.',
      where: 'Lab Signup page.',
      effect: '2 is the default. More weeks = more rows and slower load.',
    },
  },

  // ── Volunteer ──
  volunteer_semester_total_hours: {
    label: 'Volunteer Hours — Semester Total',
    type: 'number', category: 'Volunteer',
    desc: 'Total volunteer hours required per student per semester.',
    details: {
      what: 'Target total used to compute the volunteer-hours progress bar.',
      where: 'Volunteer Hours page (per-student progress tracker).',
      effect: 'Set to the program-wide expectation. Affects display only — does not block submission.',
    },
  },
  volunteer_midpoint_hours: {
    label: 'Volunteer Hours — Midpoint Target',
    type: 'number', category: 'Volunteer',
    desc: 'Hours expected by the midpoint week of the semester.',
    details: {
      what: 'Pace target used to flag "behind schedule" students at midterm.',
      where: 'Volunteer Hours page (midpoint banner).',
      effect: 'Typically 50% of semester total, but can be skewed early/late depending on program flow.',
    },
  },
  volunteer_midpoint_week: {
    label: 'Volunteer Hours — Midpoint Week',
    type: 'number', category: 'Volunteer',
    desc: 'Week number when the midpoint check applies.',
    details: {
      what: 'Week index that triggers the midpoint progress comparison.',
      where: 'Volunteer Hours page (midpoint banner).',
      effect: 'For a 16-week semester, week 8 is typical.',
    },
  },
  // Note: volunteer_semester_start / volunteer_semester_end / volunteer_current_semester
  // were retired in the audit pass. The Volunteer Hours page (and the time-card
  // grade-book report) now auto-derive the volunteer window from active class
  // start/end dates, falling back to the current calendar year. No global
  // semester-window override is exposed here anymore.

  // ── Time Clock ──
  grace_period_minutes: {
    label: 'Time Clock — Grace Period (minutes)',
    type: 'number', category: 'Time Clock',
    desc: 'Buffer before a student is flagged as late or leaving early.',
    details: {
      what: 'Allowed slop on either side of the scheduled punch-in / punch-out time.',
      where: 'Time Clock kiosk + Attendance Reports.',
      effect: '5–10 minutes is typical. Higher values reduce nag without really hiding chronic lateness.',
    },
  },

  // ── Metrics Report (was "Accountability Report" until 2026-10-08) ──
  late_cancel_hours: {
    label: 'Late Cancel Window (hours)',
    type: 'number', category: 'Metrics Report',
    desc: 'Cancelling a lab sign-up inside this many hours of its start counts as a late cancellation.',
    details: {
      what: 'How close to a booked slot a student may still cancel without it being flagged.',
      where: 'Metrics Report → Lab sign-ups → Late cancellations.',
      effect: '24 is the default. Cancels made by an instructor or a lab closure are never counted.',
    },
  },
  standing_trend_weeks: {
    label: 'Trend Window (weeks)',
    type: 'number', category: 'Metrics Report',
    desc: 'How many recent weeks the "getting worse / improving" trend compares against the semester.',
    details: {
      what: 'Recent-weeks average of events per week versus the whole term so far.',
      where: 'Metrics Report summary strip and class table.',
      effect: '3 is the default. Smaller windows react faster but swing more.',
    },
  },
  alert_noshow_week: {
    label: 'Alert — No-shows in one week (urgent)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag a student when they have this many no-shows inside a single week.',
    details: { what: 'Signed-up lab hours with no punch, counted per Monday-week.', where: 'Dashboard → Students to check on.', effect: '2 is the default. 1 would flag almost everyone at some point.' },
  },
  alert_noshow_4wk: {
    label: 'Alert — No-shows in the last 4 weeks',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag a student with this many no-shows across the last 4 weeks.',
    details: { what: 'Rolling 4-week no-show count.', where: 'Dashboard → Students to check on.', effect: '3 is the default.' },
  },
  alert_late_of4: {
    label: 'Alert — Late arrivals (of last 4 lab days)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag when this many of the last 4 attended lab days were late arrivals.',
    details: { what: 'Only days the student actually attended count toward the 4.', where: 'Dashboard → Students to check on.', effect: '3 is the default; 4 means "every time".' },
  },
  alert_early_of4: {
    label: 'Alert — Left early (of last 4 lab days)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag when this many of the last 4 attended lab days ended with an unexcused early departure.',
    details: { what: 'Excused departures never count.', where: 'Dashboard → Students to check on.', effect: '3 is the default.' },
  },
  alert_short_weeks: {
    label: 'Alert — Short on sign-ups (weeks in a row)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag when a student has been short on lab sign-ups this many consecutive completed weeks.',
    details: { what: 'All Done weeks break the run.', where: 'Dashboard → Students to check on.', effect: '2 is the default.' },
  },
  alert_deadline_of4: {
    label: 'Alert — Missed sign-up deadline (of last 4 weeks)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag when the Sunday deadline was missed this many of the last 4 weeks.',
    details: { what: 'Hours on the books at 11:59 PM Sunday were short, even if fixed later.', where: 'Dashboard → Students to check on.', effect: '3 is the default.' },
  },
  alert_wo_late_days: {
    label: 'Alert — Work order past due (days)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag when one of the student\'s own open work orders is this many calendar days past due.',
    details: { what: 'Assigned open work orders vs their due date.', where: 'Dashboard → Students to check on.', effect: '3 is the default.' },
  },
  alert_gear_days: {
    label: 'Alert — Equipment overdue (days)',
    type: 'number', category: 'Metrics Report',
    desc: 'Flag when checked-out equipment is still out this many days past its expected return.',
    details: { what: 'Asset checkouts still in checked_out status.', where: 'Dashboard → Students to check on.', effect: '3 is the default.' },
  },
  accountability_sweep_hours: {
    label: 'Alert check interval (hours)',
    type: 'number', category: 'Metrics Report',
    desc: 'Re-check every student for patterns when the last check is older than this. Runs in the background when an instructor opens the Dashboard.',
    details: { what: 'How stale the alert list may get before it refreshes itself.', where: 'Dashboard → Students to check on ("Check now" forces it).', effect: '6 is the default. A full check reads every student\'s term data and takes about a minute for a whole program.' },
  },

  // ── System ──
  app_version: {
    label: 'App Version',
    type: 'text', category: 'System',
    desc: 'Current application version string.',
    details: {
      what: 'Display-only version label.',
      where: 'Sidebar header.',
      effect: 'Update on each release; cosmetic only.',
    },
  },
  session_timeout_hours: {
    label: 'Session Timeout (hours)',
    type: 'number', category: 'System',
    desc: 'Hours before users are auto-logged out. 0 disables timeout entirely.',
    details: {
      what: 'Idle session lifetime — when exceeded the user is forced to re-authenticate.',
      where: 'AuthContext (applies to every page).',
      effect: '0 = no timeout (sessions never expire). 8–12 hours is typical for a workstation.',
    },
  },
}

// ═══════════════════════════════════════════════════════════════════════════════
// DASHBOARD-TAB SETTINGS DEFINITIONS
// ═══════════════════════════════════════════════════════════════════════════════

const DASHBOARD_SETTINGS = [
  {
    key: 'dashboard_day_view_expanded',
    label: 'Day View — Default State',
    desc: 'Whether the Day View card starts expanded when the instructor opens the dashboard.',
    details: {
      what: 'Initial open/closed state for the Day View attendance card on the dashboard.',
      where: 'Instructor Dashboard.',
      effect: 'Once an instructor manually expands or collapses, their per-device choice overrides this default.',
    },
  },
  {
    key: 'dashboard_temp_access_expanded',
    label: 'Active Temp Access — Default State',
    desc: 'Whether the Active Temp Access card starts expanded.',
    details: {
      what: 'Initial open/closed state for the Active Temp Access card on the dashboard.',
      where: 'Instructor Dashboard.',
      effect: 'Once an instructor manually expands or collapses, their per-device choice overrides this default.',
    },
  },
]

// ═══════════════════════════════════════════════════════════════════════════════
// EVALUATION (WOC RATIO) SETTINGS
// ═══════════════════════════════════════════════════════════════════════════════

const EVAL_SETTINGS = [
  {
    key: 'woc_activity_hours_per_week_student',
    label: 'Student — Hours/Week Threshold',
    desc: 'Expected work-log hours per school week to reach a 1.00× activity factor (Student role).',
    default: '1.5',
    min: '0', step: '0.1', suffix: 'hr/week',
    details: {
      what: 'The hours-per-week target that yields a full activity multiplier for students.',
      where: 'WOC Ratio scoring engine — applied to all Student-role users.',
      effect: 'Students with fewer logged hours get a proportionally lower activity factor. Higher = harder.',
    },
  },
  {
    key: 'woc_activity_hours_per_week_workstudy',
    label: 'Work Study — Hours/Week Threshold',
    desc: 'Expected work-log hours per school week to reach a 1.00× activity factor (Work Study role).',
    default: '5.0',
    min: '0', step: '0.5', suffix: 'hr/week',
    details: {
      what: 'The hours-per-week target that yields a full activity multiplier for Work Study users.',
      where: 'WOC Ratio scoring engine — applied to all Work Study-role users.',
      effect: 'Higher than the Student threshold because work-study students owe more lab time.',
    },
  },
  {
    key: 'woc_early_pct_per_day',
    label: 'Early Completion Rate',
    desc: 'Percentage points awarded per school day a WO was closed before its due date.',
    default: '0.5',
    min: '0', step: '0.1', suffix: '% per day',
    details: {
      what: 'Reward rate for closing work orders ahead of schedule, multiplied by the user\u2019s share of the WO\u2019s logged hours.',
      where: 'WOC Ratio scoring engine — applied per closed WO.',
      effect: 'Higher values incentivize aggressive early completion. Reward is capped per WO (see Max Bonus).',
    },
  },
  {
    key: 'woc_max_bonus_per_wo',
    label: 'Max Bonus Per WO',
    desc: 'Hard cap on the early-completion bonus from a single WO.',
    default: '10',
    min: '0', step: '1', suffix: '%',
    details: {
      what: 'Prevents a single early-closed WO from dominating a user\u2019s score.',
      where: 'WOC Ratio scoring engine.',
      effect: 'Lower values flatten outlier rewards. 10% is a balanced default.',
    },
  },
  {
    key: 'woc_closer_ack_bonus_pct',
    label: 'Closer Acknowledgment Bonus',
    desc: 'Flat percentage added when a user clicks Close on an early-completed WO they\u2019ve worked on.',
    default: '2',
    min: '0', step: '0.5', suffix: '%',
    details: {
      what: 'Reward for the user who actually performs the close action on an early-finished WO.',
      where: 'WOC Ratio scoring engine.',
      effect: 'Encourages students to take responsibility for closing out finished work.',
    },
  },
  {
    key: 'woc_min_closer_hours_for_ack',
    label: 'Minimum Hours for Closer Bonus',
    desc: 'Hours threshold to qualify for the closer acknowledgment bonus.',
    default: '0.25',
    min: '0', step: '0.05', suffix: 'hr',
    details: {
      what: 'Ensures someone who only logged a token amount of work cannot claim the closer bonus.',
      where: 'WOC Ratio scoring engine.',
      effect: 'Prevents drive-by closes from scoring. 0.25 hr (15 min) is the default minimum.',
    },
  },
  {
    key: 'woc_stale_threshold_days',
    label: 'Stale WO Threshold',
    desc: 'School days an open WO can sit without an update before the stale penalty starts.',
    default: '4',
    min: '1', step: '1', suffix: 'days',
    details: {
      what: 'Inactivity grace window before \u22121% per day starts accruing on an open WO.',
      where: 'WOC Ratio scoring engine — applied to open WOs the user is assigned to.',
      effect: 'Lower values are stricter. The penalty stops once the WO sees an update or is closed.',
    },
  },
]

// ═══════════════════════════════════════════════════════════════════════════════
// CATEGORY ICONS (for the General settings auto-grouping)
// ═══════════════════════════════════════════════════════════════════════════════

const CATEGORY_ICONS = {
  'Work Orders':   ClipboardList,
  'Notifications': AlertCircle,
  'Printing':      Tag,
  'Metrics':       Clock,
  'Lab Signup':    BookOpen,
  'Volunteer':     Users,
  'System':        Settings,
  'Storage':       Box,
  'General':       Sliders,
  'Time Clock':    Clock,
  'Evaluation':    Target,
}

// ═══════════════════════════════════════════════════════════════════════════════
// AUDIT LOG SETTINGS METADATA
// Numeric audit-log settings managed by AuditLogSettings tab.
// (audit_track_view_entities, audit_failed_count, and purge are handled as
// special cases inside the component since they're not simple number inputs.)
// ═══════════════════════════════════════════════════════════════════════════════

const AUDIT_SETTINGS = [
  {
    key: 'audit_retention_days',
    label: 'Retention Period',
    desc: 'How many days to keep audit log entries before they become eligible for purge.',
    default: '730',
    min: '0', step: '1', suffix: 'days',
    details: {
      what: 'Maximum age of audit log entries the purge button considers. 0 means never purge.',
      where: 'Used by the audit_log_purge() RPC when the Purge Now button is pressed.',
      effect: 'Lower values reclaim storage faster. Default 730 = ~2 years. Purge has a hard minimum of 30 days.',
    },
  },
  {
    key: 'audit_suspicious_deletes_threshold',
    label: 'Delete Burst — Threshold',
    desc: 'How many Delete actions by the same user trigger a suspicious-activity flag.',
    default: '5',
    min: '2', step: '1', suffix: 'deletes',
    details: {
      what: 'Number of Delete actions detected as a burst when they fall inside the time window.',
      where: 'Audit Log page — suspicious activity banner at the top.',
      effect: 'Lower = more sensitive. Default catches 5 deletes in 60 minutes.',
    },
  },
  {
    key: 'audit_suspicious_deletes_minutes',
    label: 'Delete Burst — Window',
    desc: 'Time window in minutes for the Delete burst detector.',
    default: '60',
    min: '1', step: '1', suffix: 'minutes',
    details: {
      what: 'Sliding window over which Delete actions are counted.',
      where: 'Audit Log page — suspicious activity banner.',
      effect: 'Larger window catches slower bursts. Default 60 minutes.',
    },
  },
  {
    key: 'audit_suspicious_updates_threshold',
    label: 'Update Burst — Threshold',
    desc: 'How many Update actions by the same user trigger a suspicious-activity flag.',
    default: '20',
    min: '2', step: '1', suffix: 'updates',
    details: {
      what: 'Number of Update actions detected as a burst when they fall inside the time window.',
      where: 'Audit Log page — suspicious activity banner.',
      effect: 'Lower = more sensitive. Default catches 20 updates in 5 minutes.',
    },
  },
  {
    key: 'audit_suspicious_updates_minutes',
    label: 'Update Burst — Window',
    desc: 'Time window in minutes for the Update burst detector.',
    default: '5',
    min: '1', step: '1', suffix: 'minutes',
    details: {
      what: 'Sliding window over which Update actions are counted.',
      where: 'Audit Log page — suspicious activity banner.',
      effect: 'Larger window catches slower bursts. Default 5 minutes.',
    },
  },
]

// ═══════════════════════════════════════════════════════════════════════════════
// FIND-A-SETTING REGISTRY (search index across all tabs)
// ═══════════════════════════════════════════════════════════════════════════════

const TAB_LABELS = {
  general: 'General',
  dashboard: 'Dashboard',
  weekly_labs: 'All Done',
  evaluation: 'WOC Ratio',
  audit: 'Audit Log',
  categories: 'Categories',
  asset_locations: 'Asset Locations',
  inv_locations: 'Inventory Locations',
  vendors: 'Vendors',
  wo_statuses: 'WO Statuses',
  classes: 'Classes',
}

function buildRegistry() {
  const reg = []

  // Critical mode toggles (top of General tab)
  reg.push({ key: 'lab_access_mode', tab: 'general', label: 'Lab Access Mode', desc: 'In Session / Summer Break / Planned Maintenance — locks out students', aliases: 'summer break shutdown students lockout closed maintenance' })
  reg.push({ key: 'maintenance_start_at', tab: 'general', label: 'Planned Maintenance Schedule', desc: 'Shutdown time shown on dashboards before a maintenance window', aliases: 'maintenance schedule shutdown downtime offline notice window' })
  reg.push({ key: 'instructor_away_mode', tab: 'general', label: 'Instructor Away Mode', desc: 'In-meeting toggle — notify students, or pause new help requests', aliases: 'meeting away help return available pause disable help button block' })
  reg.push({ key: 'instructor_return_time', tab: 'general', label: 'Expected Return Time', desc: 'Time shown to students when you are away', aliases: 'meeting return time clock' })
  reg.push({ key: 'instructor_away_until', tab: 'general', label: 'Away Ends', desc: 'Turn Away Mode off automatically — 15 min to when the lab closes', aliases: 'meeting away auto off end time timer pause help disable help button' })
  reg.push({ key: 'tv_reload_requested_at', tab: 'general', label: 'Reload TVs now', desc: 'Make every TV Display reload so it picks up the latest update', aliases: 'tv display kiosk refresh reload update deploy screen' })
  reg.push({ key: 'kiosk_display_status', tab: 'general', label: 'Display status (Raspberry Pis)', desc: 'See which TV Displays are online; restart the browser or reboot a Pi', aliases: 'tv display kiosk raspberry pi online offline status restart reboot heartbeat screen black power temperature' })

  // SETTING_META → registry
  Object.entries(SETTING_META).forEach(([key, m]) => {
    reg.push({ key, tab: 'general', label: m.label, desc: m.desc, aliases: m.category })
  })

  // Dashboard
  DASHBOARD_SETTINGS.forEach(s => {
    reg.push({ key: s.key, tab: 'dashboard', label: s.label, desc: s.desc, aliases: 'dashboard expand collapse default' })
  })

  // Weekly Labs
  reg.push({ key: 'weekly_reminders', tab: 'weekly_labs', label: 'Mark All Done — Weekly Reminders', desc: 'Per-class reminder messages shown in the All Done swipe (Time Cards), with markdown support and history', aliases: 'reminder message weekly labs tracker swipe markdown class history all done' })

  // Evaluation
  EVAL_SETTINGS.forEach(s => {
    reg.push({ key: s.key, tab: 'evaluation', label: s.label, desc: s.desc, aliases: 'woc ratio scoring evaluation' })
  })

  // Audit Log
  AUDIT_SETTINGS.forEach(s => {
    reg.push({ key: s.key, tab: 'audit', label: s.label, desc: s.desc, aliases: 'audit log retention purge suspicious failed write tracking history' })
  })
  reg.push({ key: 'audit_track_view_entities', tab: 'audit', label: 'Tracked Entity Types', desc: 'Comma-separated entity types whose page-views are logged', aliases: 'audit log read tracking view track entities' })
  reg.push({ key: 'audit_failed_count',        tab: 'audit', label: 'Failed Audit Writes',  desc: 'Counter of failed audit log INSERTs',                       aliases: 'audit log failed writes counter reset' })
  reg.push({ key: 'audit_purge_now',           tab: 'audit', label: 'Purge Old Entries',    desc: 'Permanently delete audit log entries older than retention', aliases: 'audit log purge delete clear retention' })

  // Lookup tables — searchable by section name
  reg.push({ key: 'categories', tab: 'categories', label: 'Categories', desc: 'Inventory and asset categorization', aliases: 'lookup table' })
  reg.push({ key: 'asset_locations', tab: 'asset_locations', label: 'Asset Locations', desc: 'Locations where assets live', aliases: 'lookup table location' })
  reg.push({ key: 'inv_locations', tab: 'inv_locations', label: 'Inventory Locations', desc: 'Bin / shelf locations for inventory parts', aliases: 'lookup table bin shelf' })
  reg.push({ key: 'vendors', tab: 'vendors', label: 'Vendors', desc: 'Approved vendor list for purchase orders', aliases: 'lookup table supplier' })
  reg.push({ key: 'wo_statuses', tab: 'wo_statuses', label: 'WO Statuses', desc: 'Work order status workflow definitions', aliases: 'lookup table status workflow' })
  reg.push({ key: 'terms', tab: 'terms', label: 'Academic Terms', desc: 'Semester calendars — begin/end, spring break, finals, drop/withdraw, 8-week split — entered once for classes, syllabi and the Class Schedule', aliases: 'term semester calendar dates spring fall break finals drop withdraw 8 week' })
  reg.push({ key: 'classes', tab: 'classes', label: 'Classes', desc: 'Course offerings, dates, weekly schedule, enrollment', aliases: 'class course semester student enrollment' })

  return reg
}

const SETTINGS_REGISTRY = buildRegistry()

// ═══════════════════════════════════════════════════════════════════════════════
// SHARED HOOKS — auto-save, saved-indicator
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Debounced auto-save with per-key state tracking.
 *
 * Returns:
 *   queueSave(key, value)  — schedule a save (resets the per-key debounce timer)
 *   flushSave(key)         — save immediately, useful on blur
 *   saveState              — { [key]: 'saving' | 'saved' } for UI indicators
 */
function useAutoSave(saveFn, debounceMs = 800) {
  const timersRef = useRef({})
  const pendingValuesRef = useRef({})
  const [saveState, setSaveState] = useState({})

  const doSave = useCallback(async (key, value) => {
    setSaveState(prev => ({ ...prev, [key]: 'saving' }))
    try {
      const ok = await saveFn(key, value)
      delete pendingValuesRef.current[key]
      if (ok !== false) {
        setSaveState(prev => ({ ...prev, [key]: 'saved' }))
        setTimeout(() => {
          setSaveState(prev => {
            if (prev[key] !== 'saved') return prev
            const next = { ...prev }; delete next[key]; return next
          })
        }, 2000)
      } else {
        setSaveState(prev => { const next = { ...prev }; delete next[key]; return next })
      }
    } catch {
      delete pendingValuesRef.current[key]
      setSaveState(prev => { const next = { ...prev }; delete next[key]; return next })
      // saveFn already toasted the error
    }
  }, [saveFn])

  const queueSave = useCallback((key, value) => {
    pendingValuesRef.current[key] = value
    if (timersRef.current[key]) clearTimeout(timersRef.current[key])
    timersRef.current[key] = setTimeout(() => {
      delete timersRef.current[key]
      doSave(key, pendingValuesRef.current[key])
    }, debounceMs)
  }, [doSave, debounceMs])

  const flushSave = useCallback((key) => {
    if (timersRef.current[key]) {
      clearTimeout(timersRef.current[key])
      delete timersRef.current[key]
      const value = pendingValuesRef.current[key]
      if (value !== undefined) doSave(key, value)
    }
  }, [doSave])

  // On unmount: flush all pending so a tab switch mid-edit doesn't lose data.
  useEffect(() => {
    const timers = timersRef.current
    const pending = pendingValuesRef.current
    return () => {
      Object.entries(timers).forEach(([key, timer]) => {
        clearTimeout(timer)
        const value = pending[key]
        if (value !== undefined) {
          // Fire-and-forget — we're unmounting so we can't track UI state
          saveFn(key, value).catch(() => {})
        }
      })
    }
  }, [saveFn])

  // Expose pendingValuesRef so callers can guard real-time refresh from
  // clobbering in-flight edits.
  return { queueSave, flushSave, saveState, pendingValuesRef }
}
// ═══════════════════════════════════════════════════════════════════════════════
// SHARED UI COMPONENTS — the unified design language
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * SettingCard — the unified card container used by EVERY section.
 *
 * Props:
 *   icon             — Lucide icon component
 *   title            — heading text
 *   count            — optional "(12)" count after the title
 *   accent           — 'green' | 'orange' | 'red' | 'gray' for left-border accent
 *   pill             — { tone: 'green'|'orange'|'red'|'gray', text: 'IN SESSION' }
 *   actions          — right-side header actions (buttons, search, etc.)
 *   footer           — optional footer content (rendered in muted gray panel)
 *   bodyPadded       — wrap body in default padding (use for cards without rows)
 *   children         — body content (typically <SettingRow>s or padded content)
 */
// ─── Build Info Card ──────────────────────────────────────────────────────────
// Read-only deployment info: the build version baked into the bundle by
// vite.config.js. Kiosk pages (TV Display, Time Clock) poll /version.json
// and auto-reload within ~10 minutes when this differs from the deploy;
// signed-in pages check once per login (AuthContext).
function BuildInfoCard() {
  const buildVersion = typeof __BUILD_VERSION__ !== 'undefined' ? __BUILD_VERSION__ : 'dev (no build stamp)'
  return (
    <SettingCard icon={Info} title="Build">
      <div className="px-4 py-3 flex items-start justify-between gap-4 flex-wrap">
        <div>
          <p className="text-sm font-medium text-surface-800">Deployed Build</p>
          <p className="text-xs text-surface-500 mt-0.5">
            Stamped at build time. TV displays and time clocks auto-update to new
            builds within about 10 minutes (midnight refresh remains as a backstop);
            signed-in pages check at login.
          </p>
        </div>
        <code className="text-xs bg-surface-100 text-surface-700 px-2.5 py-1.5 rounded-lg break-all">
          {buildVersion}
        </code>
      </div>
    </SettingCard>
  )
}

function SettingCard({ icon: Icon, title, count, accent, pill, actions, footer, bodyPadded, children }) {
  const cls = [
    'settings-card',
    accent ? `settings-card--accent-${accent}` : '',
  ].filter(Boolean).join(' ')

  return (
    <section className={cls}>
      <header className="settings-card-header">
        {Icon && <Icon size={16} className="settings-card-header-icon" aria-hidden="true" />}
        <h2 className="settings-card-header-title">
          {title}
          {count != null && <span className="settings-card-header-count"> ({count})</span>}
        </h2>
        {pill && (
          <span className={`settings-pill settings-pill--${pill.tone}`} aria-live="polite">
            {pill.text}
          </span>
        )}
        {actions && <div className="settings-card-header-actions">{actions}</div>}
      </header>
      <div className={`settings-card-body ${bodyPadded ? 'settings-card-body--padded' : ''}`}>
        {children}
      </div>
      {footer && <div className="settings-card-footer">{footer}</div>}
    </section>
  )
}

/**
 * SettingRow — a single setting line: label + helper + optional details + control.
 *
 * Props:
 *   id          — DOM id used for find-a-setting jump-to (e.g. `setting-foo`)
 *   label       — visible label text
 *   labelFor    — htmlFor target (id of the control)
 *   helper      — short helper text shown under the label
 *   details     — { what, where, effect } for the disclosure
 *   defaultHint — italic note (e.g. "Using default — no override saved")
 *   children    — the control(s) on the right side
 */
function SettingRow({ id, label, labelFor, helper, details, defaultHint, children }) {
  return (
    <div id={id} className="settings-row">
      <div className="settings-row-label-block">
        {labelFor ? (
          <label htmlFor={labelFor} className="settings-row-label">{label}</label>
        ) : (
          <div className="settings-row-label">{label}</div>
        )}
        {helper && <div className="settings-row-helper">{helper}</div>}
        {details && <DetailsDisclosure details={details} />}
        {defaultHint && <div className="settings-row-helper-default">{defaultHint}</div>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  )
}

/**
 * DetailsDisclosure — collapsible "Show details" block under a SettingRow label.
 * Uses native <details>/<summary> for full keyboard + screen-reader support.
 */
function DetailsDisclosure({ details }) {
  if (!details) return null
  const { what, where, effect } = details
  return (
    <details className="settings-disclosure">
      <summary className="settings-disclosure-summary">
        <ChevronRight size={11} className="settings-disclosure-summary-icon" aria-hidden="true" />
        Show details
      </summary>
      <div className="settings-disclosure-content">
        {what   && <p><strong>What it does:</strong> {what}</p>}
        {where  && <p><strong>Where it shows up:</strong> {where}</p>}
        {effect && <p><strong>Effect:</strong> {effect}</p>}
      </div>
    </details>
  )
}

/**
 * SegmentedToggle — accessible 2- or 3-way segmented switch.
 *
 * Props:
 *   value     — currently-active option value
 *   options   — [{ value, label, icon, tone? }, ...]
 *   onChange  — (newValue) => void
 *   disabled  — bool
 *   variant   — 'green' | 'orange' | 'red' | 'gray' for the pressed state color
 *   ariaLabel — optional label for the role="group"
 */
function SegmentedToggle({ value, options, onChange, disabled, variant, ariaLabel }) {
  const cls = ['settings-segmented', variant ? `settings-segmented--${variant}` : ''].filter(Boolean).join(' ')
  return (
    <div className={cls} role="group" aria-label={ariaLabel || 'Toggle'}>
      {options.map(opt => {
        const Icon = opt.icon
        const pressed = value === opt.value
        return (
          <button
            key={opt.value}
            type="button"
            className="settings-segmented-btn"
            aria-pressed={pressed}
            disabled={disabled}
            onClick={() => { if (!pressed) onChange(opt.value) }}
          >
            {Icon && <Icon size={14} aria-hidden="true" />}
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * SavedIndicator — small "✓ Saved" / "Saving…" pulse next to a control.
 * Uses aria-live="polite" so screen readers announce save success.
 */
function SavedIndicator({ state }) {
  const isSaving = state === 'saving'
  const isSaved = state === 'saved'
  const cls = [
    'settings-saved-indicator',
    isSaved ? 'settings-saved-indicator--visible' : '',
    isSaving ? 'settings-saved-indicator--saving' : '',
  ].filter(Boolean).join(' ')
  return (
    <span className={cls} aria-live="polite">
      {isSaving && <><Loader2 size={11} className="animate-spin" aria-hidden="true" /> Saving…</>}
      {isSaved && <><Check size={12} aria-hidden="true" /> Saved</>}
    </span>
  )
}

/**
 * DebouncedInput — text/number/date/email input with built-in auto-save.
 * Saves on debounce timer and on blur.
 */
function DebouncedInput({ id, type = 'text', value, onChange, onBlur, suffix, className, ...rest }) {
  return (
    <>
      <input
        id={id}
        type={type}
        value={value ?? ''}
        onChange={e => onChange(e.target.value)}
        onBlur={onBlur}
        className={`settings-input ${className || ''}`}
        {...rest}
      />
      {suffix && <span className="settings-input-suffix">{suffix}</span>}
    </>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIND-A-SETTING SEARCH BAR
// ═══════════════════════════════════════════════════════════════════════════════

function FindASetting({ onJump }) {
  const [query, setQuery] = useState('')
  const inputId = useId()

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return []
    return SETTINGS_REGISTRY.filter(s => {
      const haystack = `${s.label} ${s.desc} ${s.aliases || ''} ${TAB_LABELS[s.tab] || ''}`.toLowerCase()
      return haystack.includes(q)
    }).slice(0, 12)
  }, [query])

  const handleJump = (m) => {
    setQuery('')
    onJump(m.tab, m.key)
  }

  return (
    <div className="settings-search">
      <Search size={16} className="settings-search-icon" aria-hidden="true" />
      <label htmlFor={inputId} className="dash-sr-only">Find a setting</label>
      <input
        id={inputId}
        type="search"
        className="settings-search-input"
        placeholder="Find a setting…"
        value={query}
        onChange={e => setQuery(e.target.value)}
        aria-controls="settings-search-results"
        aria-expanded={query.trim().length > 0}
      />
      {query && (
        <button
          type="button"
          className="settings-search-clear"
          onClick={() => setQuery('')}
          aria-label="Clear search"
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}

      {query.trim() && (
        <div id="settings-search-results" className="settings-search-results" role="listbox">
          {matches.length === 0 ? (
            <div className="settings-search-empty">No settings match "{query}"</div>
          ) : (
            matches.map(m => (
              <button
                key={`${m.tab}-${m.key}`}
                type="button"
                className="settings-search-result"
                role="option"
                aria-selected="false"
                onClick={() => handleJump(m)}
              >
                <div className="settings-search-result-row">
                  <span className="settings-search-result-tab">{TAB_LABELS[m.tab] || m.tab}</span>
                  <span className="settings-search-result-label">{m.label}</span>
                </div>
                {m.desc && <div className="settings-search-result-desc">{m.desc}</div>}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN PAGE
// ═══════════════════════════════════════════════════════════════════════════════

export default function SettingsPage() {
  const { hasPerm, permsLoading } = usePermissions('Settings')
  const [tab, setTab] = useState('general')

  // Tab definitions, grouped for visual dividers
  const TAB_GROUPS = [
    {
      label: 'Operations',
      items: [
        { id: 'general', label: 'General', icon: Sliders },
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { id: 'weekly_labs', label: 'All Done', icon: FlaskConical },
        { id: 'evaluation', label: 'WOC Ratio', icon: Target },
        { id: 'audit',      label: 'Audit Log', icon: FileSearch },
      ],
    },
    {
      label: 'Lookups',
      items: [
        { id: 'categories', label: 'Categories', icon: Tag },
        { id: 'asset_locations', label: 'Asset Locations', icon: MapPin },
        { id: 'inv_locations', label: 'Inventory Locations', icon: Box },
        { id: 'vendors', label: 'Vendors', icon: Truck },
        { id: 'wo_statuses', label: 'WO Statuses', icon: ClipboardList },
      ],
    },
    {
      label: 'Academic',
      items: [
        { id: 'terms', label: 'Terms', icon: Calendar },
        { id: 'classes', label: 'Classes', icon: GraduationCap },
      ],
    },
  ]

  // Find-a-setting jump: switch tab, scroll to row, briefly highlight.
  const jumpToSetting = useCallback((targetTab, key) => {
    setTab(targetTab)
    setTimeout(() => {
      const el = document.getElementById(`setting-${key}`)
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' })
        el.classList.add('settings-row--highlight')
        setTimeout(() => el.classList.remove('settings-row--highlight'), 2000)
      }
    }, 150)
  }, [])

  if (permsLoading) {
    return (
      <div className="settings-root p-4 lg:p-6">
        <div className="settings-loading">
          <Loader2 size={24} className="mx-auto mb-3 animate-spin" aria-hidden="true" />
          <p className="text-sm">Loading…</p>
        </div>
      </div>
    )
  }

  if (!hasPerm('view_page')) {
    return (
      <div className="settings-root p-4 lg:p-6">
        <div className="settings-empty">
          <Settings size={40} className="settings-empty-icon mx-auto" aria-hidden="true" />
          <p className="settings-empty-text">You do not have permission to access Settings.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="settings-root p-4 lg:p-6 space-y-4">
      {/* ── Page header + find-a-setting search ── */}
      <div className="space-y-3">
        <h1 className="settings-page-title">
          <Settings size={20} className="settings-page-title-icon" aria-hidden="true" /> Settings
        </h1>
        <FindASetting onJump={jumpToSetting} />
      </div>

      {/* ── Tab bar ── */}
      <nav className="settings-tabs" aria-label="Settings sections">
        {TAB_GROUPS.map((group, gIdx) => (
          <Fragment key={group.label}>
            {gIdx > 0 && <div className="settings-tabs-divider" aria-hidden="true" />}
            {group.items.map(t => {
              const Icon = t.icon
              const active = tab === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`settings-tab ${active ? 'settings-tab--active' : ''}`}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setTab(t.id)}
                >
                  <Icon size={14} aria-hidden="true" /> {t.label}
                </button>
              )
            })}
          </Fragment>
        ))}
      </nav>

      {/* ── Active tab content ── */}
      {tab === 'general' && <GeneralSettings />}
      {tab === 'dashboard' && <DashboardSettings />}
      {tab === 'weekly_labs' && <WeeklyLabsSettings />}
      {tab === 'evaluation' && <EvaluationSettings />}
      {tab === 'audit' && <AuditLogSettings />}
      {tab === 'categories' && <CategoriesSection />}
      {tab === 'asset_locations' && <AssetLocationsSection />}
      {tab === 'inv_locations' && <InventoryLocationsSection />}
      {tab === 'vendors' && <VendorsSection />}
      {tab === 'wo_statuses' && <WOStatusesSection />}
      {tab === 'terms' && <TermsSection />}
      {tab === 'classes' && <ClassesSection />}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// LAB ACCESS MODE CARD
// Critical operational toggle — has confirmation modal + audit log + PM auto-pause sync
// ═══════════════════════════════════════════════════════════════════════════════

function LabAccessModeCard() {
  const { profile, realProfile, isEmulating } = useAuth()
  // Planned Maintenance is super-admin only (real account, not emulated).
  const isSuperAdmin = isSuperAdminEmail(realProfile?.email) && !isEmulating
  const [mode, setMode] = useState(null)         // 'in_session' | 'summer_break' | 'planned_maintenance' | null
  const [saving, setSaving] = useState(false)
  const [confirm, setConfirm] = useState(null)   // pending target mode
  const userName = profile ? `${profile.first_name} ${(profile.last_name || '').charAt(0)}.` : ''
  const maint = useMaintenanceWindow()

  // ── Fetch current value ──
  const fetchMode = useCallback(async () => {
    try {
      const data = mustData(await supabase
        .from('settings')
        .select('setting_value')
        .eq('setting_key', 'lab_access_mode')
        .maybeSingle(), 'settings.select')
      setMode(data?.setting_value || 'in_session')
    } catch {
      setMode('in_session')
    }
  }, [])

  useEffect(() => { fetchMode() }, [fetchMode])

  // ── Realtime sync ──
  useEffect(() => {
    const channelId = `lab-access-mode-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const channel = subscribeWithReconnect(channelId, ch => ch
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'settings',
        filter: 'setting_key=eq.lab_access_mode',
      }, (payload) => {
        setMode(payload.new?.setting_value || 'in_session')
      }))
    return () => { channel() }
  }, [])

  // Generic upsert used by the maintenance scheduler (same shape as InstructorAwayCard)
  const upsertSetting = useCallback(async (key, value, description) => {
    const { data: rows, error } = await supabase
      .from('settings')
      .update({
        setting_value: value,
        updated_at: new Date().toISOString(),
        updated_by: userName,
      })
      .eq('setting_key', key)
      .select()
    if (error) throw error
    if (!rows || rows.length === 0) {
      const { data: ins, error: insErr } = await supabase.from('settings').insert({
        setting_key: key,
        setting_value: value,
        description,
        category: 'System',
        updated_at: new Date().toISOString(),
        updated_by: userName,
      }).select()
      if (insErr) throw insErr
      if (!ins || ins.length === 0) throw new Error(`Insert of ${key} returned no rows (permissions?)`)
    }
  }, [userName])

  const MODE_LABELS = {
    in_session: 'In Session',
    summer_break: 'Summer Break',
    planned_maintenance: 'Planned Maintenance',
  }

  const applyMode = async (newMode) => {
    setSaving(true)
    setConfirm(null)
    const oldMode = mode
    try {
      // Update lab_access_mode
      await upsertSetting(
        'lab_access_mode', newMode,
        'Controls whether students and work study can access the system',
      )

      // Returning to In Session from Planned Maintenance clears the schedule
      // (decision E) so a stale window never lingers on dashboards.
      const clearedSchedule = oldMode === 'planned_maintenance' && newMode === 'in_session' && maint.isScheduled
      if (clearedSchedule) {
        await upsertSetting('maintenance_start_at', '', 'Planned maintenance start (fake-UTC timestamp)')
        await upsertSetting('maintenance_end_at', '', 'Planned maintenance expected return (fake-UTC timestamp)')
        await upsertSetting('maintenance_message', '', 'One-line note shown to users about planned maintenance')
      }

      setMode(newMode)

      // ── PM generation is intentionally NOT synced here ───────────────────
      // Lab Access Mode only controls student/work-study lockout. PM work
      // order generation is managed manually on the Preventive Maintenance
      // page (see usePMSchedules.js → pm_generation_paused). Decoupled by
      // request so breaks don't force PM state either direction.

      // ── Audit log ────────────────────────────────────────────────────────
      const actionByMode = {
        summer_break: 'Enable Summer Break Mode',
        planned_maintenance: 'Enable Planned Maintenance Mode',
        in_session: 'Restore In-Session Access',
      }
      const detailsByMode = {
        summer_break: 'Lab Access Mode set to Summer Break — students and work study locked out.',
        planned_maintenance: 'Lab Access Mode set to Planned Maintenance — students and work study locked out.',
        in_session: 'Lab Access Mode restored to In Session — students and work study have access.'
          + (clearedSchedule ? ' Maintenance schedule cleared.' : ''),
      }
      try {
        await supabase.from('audit_log').insert({
          user_email: profile?.email || 'unknown',
          user_name: profile ? `${profile.first_name} ${profile.last_name}` : 'Unknown',
          action: actionByMode[newMode] || 'Change Lab Access Mode',
          entity_type: 'Setting',
          entity_id: 'lab_access_mode',
          field_changed: 'lab_access_mode',
          old_value: oldMode,
          new_value: newMode,
          details: detailsByMode[newMode] || `Lab Access Mode set to ${newMode}.`,
        })
      } catch (auditErr) {
        console.warn('[LabAccessMode] Audit log failed (non-fatal):', auditErr.message)
      }

      toast.success(newMode === 'in_session'
        ? 'In-Session Mode restored — students & work study have access'
        : `${MODE_LABELS[newMode]} Mode enabled — students & work study locked out`)
    } catch (err) {
      toast.error('Failed to update Lab Access Mode: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  const isSummerBreak = mode === 'summer_break'
  const isMaintenance = mode === 'planned_maintenance'
  const isLocked = isSummerBreak || isMaintenance
  const isLoading = mode === null

  // Card visual state — orange for either locked mode; icon distinguishes them
  const accent = isLocked ? 'orange' : 'green'
  const pill = isMaintenance
    ? { tone: 'orange', text: 'Planned Maintenance' }
    : isSummerBreak
      ? { tone: 'orange', text: 'Summer Break' }
      : { tone: 'green', text: 'In Session' }
  const HeaderIcon = isMaintenance ? Wrench : isSummerBreak ? MoonStar : Sun

  // Non-super-admins see the maintenance option only when it is the active
  // state (so the toggle reflects reality); they cannot select it.
  const toggleOptions = [
    { value: 'in_session', label: 'In Session', icon: Sun },
    { value: 'summer_break', label: 'Summer Break', icon: MoonStar },
    ...((isSuperAdmin || isMaintenance)
      ? [{ value: 'planned_maintenance', label: 'Planned Maintenance', icon: Wrench }]
      : []),
  ]
  const toggleDisabled = saving || isLoading || (isMaintenance && !isSuperAdmin)

  const helperText = isMaintenance
    ? 'Students and Work Study users are locked out for planned maintenance. The Time Clock kiosk is also disabled. Instructors retain full access.'
    : isSummerBreak
      ? 'Students and Work Study users are locked out. The Time Clock kiosk is also disabled. Instructors retain full access.'
      : 'All users can access the system normally. Switch to Summer Break to lock out students during semester breaks.'

  return (
    <>
      <SettingCard
        icon={HeaderIcon}
        title="Lab Access Mode"
        accent={accent}
        pill={isLoading ? { tone: 'gray', text: 'Loading…' } : pill}
        footer={
          <>
            <Info size={13} className="settings-card-footer-icon" aria-hidden="true" />
            <span>
              Changes take effect immediately for all logged-in users and the Time Clock kiosk.
              Use Summer Break for semester breaks and Planned Maintenance for scheduled system work.
            </span>
          </>
        }
      >
        <SettingRow
          id="setting-lab_access_mode"
          label="Student & Work Study access"
          helper={helperText}
          details={{
            what: 'Single switch that controls whether non-instructor users can log in at all. Summer Break and Planned Maintenance lock students out identically; only the message they see differs.',
            where: 'Affects every page, the Time Clock kiosk, and the Lab Status display. PM work order generation is managed separately on the Preventive Maintenance page.',
            effect: 'Switching to a locked mode shows a "Lab Closed" or "Scheduled Maintenance" screen to students. Switching back to In Session restores all access immediately and clears any maintenance schedule.',
          }}
        >
          <SegmentedToggle
            value={mode}
            ariaLabel="Lab access mode"
            disabled={toggleDisabled}
            variant={isLocked ? 'orange' : 'green'}
            options={toggleOptions}
            onChange={(v) => setConfirm(v)}
          />
          {saving && (
            <span className="settings-saved-indicator settings-saved-indicator--saving">
              <Loader2 size={11} className="animate-spin" aria-hidden="true" /> Saving…
            </span>
          )}
          {isMaintenance && !isSuperAdmin && (
            <span className="settings-row-helper-default">Managed by the program administrator.</span>
          )}
        </SettingRow>

        {isSuperAdmin && (
          <MaintenanceScheduler
            maint={maint}
            mode={mode}
            saving={saving}
            upsertSetting={upsertSetting}
            profile={profile}
            onRequestLock={() => setConfirm('planned_maintenance')}
          />
        )}
      </SettingCard>

      {/* ── Confirmation modal ── */}
      <LabAccessConfirmModal
        confirm={confirm}
        saving={saving}
        maint={maint}
        onCancel={() => setConfirm(null)}
        onConfirm={() => applyMode(confirm)}
      />
    </>
  )
}

// ── Planned Maintenance scheduler (super admin only) ─────────────────────────
// Sets the informational schedule that drives the dashboard banner. It does
// NOT flip the lockout — that stays a deliberate manual toggle (decision A).
function MaintenanceScheduler({ maint, mode, saving, upsertSetting, profile, onRequestLock }) {
  const [start, setStart] = useState('')
  const [end, setEnd] = useState('')
  const [message, setMessage] = useState('')
  const [noticeDays, setNoticeDays] = useState(String(DEFAULT_NOTICE_DAYS))
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')     // live-region text
  const [error, setError] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)
  const startId = useId(), endId = useId(), msgId = useId(), daysId = useId()
  const errId = useId(), statusId = useId()

  // Hydrate form from stored values whenever they change (realtime included)
  useEffect(() => {
    if (maint.loading) return
    setStart(fakeUtcToInputValue(maint.startAt))
    setEnd(fakeUtcToInputValue(maint.endAt))
    setMessage(maint.message || '')
    setNoticeDays(String(maint.noticeDays))
  }, [maint.loading, maint.startAt, maint.endAt, maint.message, maint.noticeDays])

  const dirty = start !== fakeUtcToInputValue(maint.startAt)
    || end !== fakeUtcToInputValue(maint.endAt)
    || message.trim() !== (maint.message || '')
    || String(parseInt(noticeDays, 10) || 0) !== String(maint.noticeDays)

  const validate = () => {
    if (!start) return 'A start date and time is required.'
    if (end && new Date(end).getTime() <= new Date(start).getTime()) return 'Expected return must be after the start time.'
    const d = parseInt(noticeDays, 10)
    if (!Number.isFinite(d) || d < 0 || d > 365) return 'Notice period must be between 0 and 365 days.'
    if (message.length > 200) return 'Message must be 200 characters or fewer.'
    return ''
  }

  const audit = async (action, details) => {
    try {
      await supabase.from('audit_log').insert({
        user_email: profile?.email || 'unknown',
        user_name: profile ? `${profile.first_name} ${profile.last_name}` : 'Unknown',
        action,
        entity_type: 'Setting',
        entity_id: 'maintenance_start_at',
        field_changed: 'maintenance schedule',
        old_value: maint.startAt || '',
        new_value: inputValueToFakeUtc(start) || '',
        details,
      })
    } catch (e) {
      console.warn('[MaintenanceScheduler] Audit log failed (non-fatal):', e.message)
    }
  }

  const save = async () => {
    const v = validate()
    setError(v)
    if (v) return
    setBusy(true); setStatus('')
    try {
      await upsertSetting('maintenance_start_at', inputValueToFakeUtc(start) || '', 'Planned maintenance start (fake-UTC timestamp)')
      await upsertSetting('maintenance_end_at', inputValueToFakeUtc(end) || '', 'Planned maintenance expected return (fake-UTC timestamp)')
      await upsertSetting('maintenance_message', message.trim(), 'One-line note shown to users about planned maintenance')
      await upsertSetting('maintenance_notice_days', String(parseInt(noticeDays, 10)), 'Days before a planned maintenance start that the dashboard notice appears')
      await audit('Schedule Planned Maintenance',
        `Maintenance scheduled for ${formatMaintenanceDateTime(inputValueToFakeUtc(start))}`
        + (end ? `, expected return ${formatMaintenanceDateTime(inputValueToFakeUtc(end))}` : '')
        + `. Notice ${parseInt(noticeDays, 10)} days.`
        + (message.trim() ? ` Message: "${message.trim()}"` : ''))
      setStatus('Maintenance schedule saved. Dashboards will show the notice.')
      toast.success('Maintenance schedule saved')
      maint.refresh()
    } catch (e) {
      setError('Save failed: ' + e.message)
    } finally {
      setBusy(false)
    }
  }

  const clear = async () => {
    setConfirmClear(false)
    setBusy(true); setStatus(''); setError('')
    try {
      await upsertSetting('maintenance_start_at', '', 'Planned maintenance start (fake-UTC timestamp)')
      await upsertSetting('maintenance_end_at', '', 'Planned maintenance expected return (fake-UTC timestamp)')
      await upsertSetting('maintenance_message', '', 'One-line note shown to users about planned maintenance')
      await audit('Clear Planned Maintenance Schedule', 'Maintenance schedule cleared; dashboard notice removed.')
      setStart(''); setEnd(''); setMessage('')
      setStatus('Maintenance schedule cleared.')
      toast.success('Maintenance schedule cleared')
      maint.refresh()
    } catch (e) {
      setError('Clear failed: ' + e.message)
    } finally {
      setBusy(false)
    }
  }

  const disabled = busy || saving || maint.loading
  const showNudge = maint.isScheduled && maint.hasStarted && mode === 'in_session'
  const inputStyle = { minHeight: 44 }

  return (
    <div className="settings-row" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 12 }}>
      <div className="settings-row-label-block">
        <div className="settings-row-label" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <Wrench size={14} aria-hidden="true" /> Planned maintenance schedule
        </div>
        <div className="settings-row-helper">
          Enter the shutdown time here first. A notice appears on every dashboard once the notice period begins.
          When you are ready to start, switch the mode above to <strong>Planned Maintenance</strong> — the schedule
          never locks anyone out on its own.
        </div>
        {maint.isScheduled && (
          <div className="settings-row-helper" style={{ marginTop: 4 }}>
            Currently scheduled: <strong>{formatMaintenanceDateTime(maint.startAt)}</strong>
            {maint.endAt && <> → back {formatMaintenanceDateTime(maint.endAt)}</>}
            {' '}({maint.hasStarted ? 'window has started' : `starts in ${maint.countdown}`})
          </div>
        )}
      </div>

      {showNudge && (
        <div className="settings-modal-warning" role="status">
          <AlertTriangle size={18} className="settings-modal-warning-icon" aria-hidden="true" />
          <p className="settings-modal-warning-text" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
            <span>The scheduled maintenance window has started but students still have access.</span>
            <button
              type="button"
              className="settings-modal-btn settings-modal-btn--warn"
              style={inputStyle}
              onClick={onRequestLock}
              disabled={disabled}
            >
              <Wrench size={14} aria-hidden="true" /> Switch to Planned Maintenance now
            </button>
          </p>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
        <div>
          <label htmlFor={startId} className="settings-row-label">Shutdown starts <span aria-hidden="true">*</span></label>
          <input
            id={startId}
            type="datetime-local"
            className="settings-input"
            style={{ ...inputStyle, width: '100%', boxSizing: 'border-box' }}
            value={start}
            onChange={e => { setStart(e.target.value); setError('') }}
            disabled={disabled}
            required
            aria-required="true"
            aria-invalid={!!error && !start}
            aria-describedby={error ? errId : undefined}
          />
        </div>
        <div>
          <label htmlFor={endId} className="settings-row-label">Expected return (optional)</label>
          <input
            id={endId}
            type="datetime-local"
            className="settings-input"
            style={{ ...inputStyle, width: '100%', boxSizing: 'border-box' }}
            value={end}
            min={start || undefined}
            onChange={e => { setEnd(e.target.value); setError('') }}
            disabled={disabled}
            aria-describedby={error ? errId : undefined}
          />
        </div>
        <div>
          <label htmlFor={daysId} className="settings-row-label">Show notice this many days ahead</label>
          <input
            id={daysId}
            type="number"
            min="0"
            max="365"
            step="1"
            className="settings-input settings-input--num"
            style={inputStyle}
            value={noticeDays}
            onChange={e => { setNoticeDays(e.target.value); setError('') }}
            disabled={disabled}
            aria-describedby={error ? errId : undefined}
          />
          <span className="settings-input-suffix" style={{ marginLeft: 6 }}>days (default {DEFAULT_NOTICE_DAYS})</span>
        </div>
      </div>

      <div>
        <label htmlFor={msgId} className="settings-row-label">Message to users (optional)</label>
        <input
          id={msgId}
          type="text"
          maxLength={200}
          className="settings-input"
          style={{ ...inputStyle, width: '100%', boxSizing: 'border-box' }}
          placeholder="e.g. Upgrading the lab network — submit work orders before Friday"
          value={message}
          onChange={e => { setMessage(e.target.value); setError('') }}
          disabled={disabled}
        />
      </div>

      {/* Validation + status live regions */}
      <div id={errId} role="alert" style={{ color: '#c92a2a', fontSize: '0.82rem', minHeight: error ? undefined : 0 }}>
        {error}
      </div>
      <div id={statusId} role="status" aria-live="polite" style={{ color: '#2b8a3e', fontSize: '0.82rem', minHeight: status ? undefined : 0 }}>
        {status}
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="settings-modal-btn settings-modal-btn--ok"
          style={inputStyle}
          onClick={save}
          disabled={disabled || !dirty}
        >
          {busy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
          {maint.isScheduled ? 'Update schedule' : 'Save schedule'}
        </button>
        {maint.isScheduled && (
          <button
            type="button"
            className="settings-modal-btn settings-modal-btn--secondary"
            style={inputStyle}
            onClick={() => setConfirmClear(true)}
            disabled={disabled}
          >
            <X size={14} aria-hidden="true" /> Clear schedule
          </button>
        )}
      </div>

      <ConfirmDialog
        open={confirmClear}
        variant="danger"
        title="Clear maintenance schedule?"
        message="The dashboard notice will be removed for everyone. The current access mode is not changed."
        confirmLabel="Clear schedule"
        onConfirm={clear}
        onClose={() => setConfirmClear(false)}
      />
    </div>
  )
}

function LabAccessConfirmModal({ confirm, saving, maint, onCancel, onConfirm }) {
  const isOpen = !!confirm
  const dialogRef = useDialogA11y(isOpen, onCancel)
  const titleId = useId()

  if (!isOpen) return null
  const isMaint = confirm === 'planned_maintenance'
  const isWarn = confirm === 'summer_break' || isMaint
  const Icon = isMaint ? Wrench : isWarn ? MoonStar : Sun
  const title = isMaint ? 'Start Planned Maintenance?'
    : isWarn ? 'Enable Summer Break Mode?'
    : 'Restore In-Session Access?'
  const cta = isMaint ? 'Start Maintenance'
    : isWarn ? 'Enable Summer Break'
    : 'Restore Access'

  return (
    <div
      className="settings-modal-overlay"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="settings-modal"
      >
        <header className={`settings-modal-header ${isWarn ? 'settings-modal-header--warn' : 'settings-modal-header--ok'}`}>
          <span className="settings-modal-header-icon-wrap">
            <Icon size={20} aria-hidden="true" />
          </span>
          <h3 id={titleId} className="settings-modal-title">{title}</h3>
        </header>

        <div className="settings-modal-body">
          {isWarn ? (
            <>
              <div className="settings-modal-warning">
                <AlertTriangle size={18} className="settings-modal-warning-icon" aria-hidden="true" />
                <p className="settings-modal-warning-text">
                  This will <strong>immediately</strong> lock out all Students and Work Study users.
                  They will see a {isMaint ? '"Scheduled Maintenance"' : '"Lab Closed"'} screen and cannot access any part of the system.
                  The Time Clock kiosk will also be disabled.
                </p>
              </div>
              {isMaint && maint?.isScheduled && (
                <p className="settings-modal-text">
                  Scheduled window: <strong>{formatMaintenanceDateTime(maint.startAt)}</strong>
                  {maint.endAt && <> → expected return <strong>{formatMaintenanceDateTime(maint.endAt)}</strong></>}.
                  Students will see the expected return time on the locked screen.
                </p>
              )}
              {isMaint && !maint?.isScheduled && (
                <p className="settings-modal-text">
                  No schedule is set, so the locked screen will not show an expected return time.
                  You can still proceed.
                </p>
              )}
              <p className="settings-modal-text">
                <strong>Instructors are not affected.</strong> You can restore access at any time
                by switching back to In Session.
              </p>
              <p className="settings-modal-text" style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                <Info size={14} aria-hidden="true" style={{ flexShrink: 0, marginTop: 2 }} />
                <span>
                  This <strong>does not</strong> pause PM work order generation. Pause or resume PMs
                  manually on the Preventive Maintenance page.
                </span>
              </p>
            </>
          ) : (
            <p className="settings-modal-text">
              This will restore full access to all Students and Work Study users immediately.
              The Time Clock kiosk will also be re-enabled.
              {maint?.isScheduled && <> The maintenance schedule and dashboard notice will be cleared.</>}
            </p>
          )}
        </div>

        <footer className="settings-modal-footer">
          <button
            type="button"
            className="settings-modal-btn settings-modal-btn--secondary"
            onClick={onCancel}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className={`settings-modal-btn ${isWarn ? 'settings-modal-btn--warn' : 'settings-modal-btn--ok'}`}
            onClick={onConfirm}
            disabled={saving}
          >
            {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Icon size={14} aria-hidden="true" />}
            {cta}
          </button>
        </footer>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// INSTRUCTOR AWAY (MEETING) MODE CARD
// ═══════════════════════════════════════════════════════════════════════════════

// Away end-time presets. 'close' = today's lab closing time (Lab Sign Up).
const AWAY_END_PRESETS = [
  { value: 15, label: '15 min' },
  { value: 30, label: '30 min' },
  { value: 60, label: '1 hr' },
  { value: 120, label: '2 hr' },
  { value: 'close', label: 'When lab closes' },
  { value: 'none', label: 'No end time' },
]

const AWAY_DESC = {
  instructor_away_mode: 'When true, students are told instructor is in a meeting when requesting help',
  instructor_return_time: 'Return time shown to students when instructor is away in a meeting',
  instructor_away_blocks_help: 'When true (and Away Mode is on), students cannot send new help requests',
  instructor_away_until: 'When Away Mode turns itself off (fake-UTC); empty = no end time',
}

function InstructorAwayCard() {
  const { profile } = useAuth()
  const [away, setAway] = useState(null)                 // readAwaySettings() result; null = loading
  const [returnTime, setReturnTime] = useState('')
  const [savedReturnTime, setSavedReturnTime] = useState('')
  const [saving, setSaving] = useState(false)
  const [returnTimeSaveState, setReturnTimeSaveState] = useState(null)  // 'saving' | 'saved'
  // Which end-time preset applies the next time Away is switched on (or is
  // re-applied while away). null = keep the end time already saved.
  const [endPreset, setEndPreset] = useState(null)
  const [calendarRow, setCalendarRow] = useState(undefined) // today's lab_calendar row (for "When lab closes")
  const [now, setNow] = useState(() => new Date())
  const [announce, setAnnounce] = useState('')
  const userName = profile ? `${profile.first_name} ${(profile.last_name || '').charAt(0)}.` : ''
  const returnTimeId = useId()
  const presetsLabelId = useId()
  const returnTimeDebounceRef = useRef(null)
  const autoClearingRef = useRef(false)

  // ── Fetch current values ──
  const fetchAway = useCallback(async () => {
    try {
      const data = mustData(await supabase
        .from('settings')
        .select('setting_key, setting_value')
        .in('setting_key', AWAY_SETTING_KEYS), 'settings.select')
      const s = readAwaySettings(data)
      setAway(s)
      setReturnTime(s.returnTime)
      setSavedReturnTime(s.returnTime)
    } catch {
      setAway(prev => prev || readAwaySettings([]))
    }
  }, [])

  useEffect(() => { fetchAway() }, [fetchAway])

  // ── Today's lab hours (for the "When lab closes" preset) ──
  const todayKey = (() => {
    const p = n => String(n).padStart(2, '0')
    return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`
  })()
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const data = mustData(await supabase
          .from('lab_calendar')
          .select('status, start_time, end_time')
          .gte('date', `${todayKey}T00:00:00`)
          .lte('date', `${todayKey}T23:59:59`)
          .limit(1), 'lab_calendar.select')
        if (!cancelled) setCalendarRow(data && data.length > 0 ? data[0] : null)
      } catch {
        if (!cancelled) setCalendarRow(null)
      }
    })()
    return () => { cancelled = true }
  }, [todayKey])

  // ── 30 s tick so the card notices an end time passing ──
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 30000)
    return () => clearInterval(id)
  }, [])

  // ── Realtime sync (any of the four keys → re-read all four) ──
  useEffect(() => {
    const channelId = `instructor-away-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const channel = subscribeWithReconnect(channelId, ch => {
      let c = ch
      for (const key of AWAY_SETTING_KEYS) {
        c = c.on('postgres_changes', {
          event: '*', schema: 'public', table: 'settings',
          filter: `setting_key=eq.${key}`,
        }, () => { fetchAway() })
      }
      return c
    }, { tag: 'Settings', onReconnect: fetchAway })
    return () => { channel() }
  }, [fetchAway])

  // ── Upsert helper ──
  const upsertSetting = async (key, value) => {
    const { data: rows, error } = await supabase
      .from('settings')
      .update({
        setting_value: value,
        updated_at: new Date().toISOString(),
        updated_by: userName,
      })
      .eq('setting_key', key)
      .select()
    if (error) throw error
    if (!rows || rows.length === 0) {
      const { data: ins, error: insErr } = await supabase.from('settings').insert({
        setting_key: key,
        setting_value: value,
        description: AWAY_DESC[key] || '',
        category: 'System',
        updated_at: new Date().toISOString(),
        updated_by: userName,
      }).select()
      if (insErr) throw insErr
      if (!ins || ins.length === 0) throw new Error(`Could not save ${key} (permission denied)`)
    }
  }

  const writeAudit = async (action, oldValue, newValue, details) => {
    try {
      await supabase.from('audit_log').insert({
        user_email: profile?.email || 'unknown',
        user_name: profile ? `${profile.first_name} ${profile.last_name}` : 'Unknown',
        action,
        entity_type: 'Setting',
        entity_id: 'instructor_away_mode',
        field_changed: 'instructor_away_mode',
        old_value: oldValue,
        new_value: newValue,
        details,
      })
    } catch (auditErr) {
      console.warn('[InstructorAway] Audit log failed (non-fatal):', auditErr.message)
    }
  }

  // Default preset for the next "go Away": the lab's closing time when there
  // is one still ahead today, otherwise no end time.
  const closeUntil = awayUntilForPreset('close', { now, calendarRow })
  const canUseClose = closeUntil != null && closeUntil !== ''
  const effectivePreset = endPreset ?? (canUseClose ? 'close' : 'none')

  // ── Switch to Available (manual or automatic) ──
  const goAvailable = async ({ automatic = false } = {}) => {
    const prev = away ? awayState(away, now) : 'available'
    await upsertSetting('instructor_away_mode', 'false')
    await upsertSetting('instructor_away_blocks_help', 'false')
    await upsertSetting('instructor_away_until', '')
    await upsertSetting('instructor_return_time', '')
    setAway({ away: false, returnTime: '', blocksHelp: false, until: '' })
    setReturnTime('')
    setSavedReturnTime('')
    setEndPreset(null)
    await writeAudit(
      automatic ? 'Instructor Away Mode Ended Automatically' : 'Disable Instructor Away Mode',
      automatic ? 'true (expired)' : prev, 'false',
      automatic
        ? `Instructor away mode turned itself off at its end time (${fakeUtcLabel(away?.until) || 'unknown'}).`
        : 'Instructor away mode disabled — back from meeting.')
  }

  // ── An end time passed while still marked Away → clear it ──
  // Every screen already treats an expired Away as Available; this just
  // makes the stored values match, once, by whoever has Settings open.
  useEffect(() => {
    if (!away || autoClearingRef.current) return
    if (!isAwayExpired(away, now)) return
    autoClearingRef.current = true
    ;(async () => {
      try {
        await goAvailable({ automatic: true })
        setAnnounce('Away Mode ended at its scheduled time. You are now Available.')
      } catch (err) {
        console.warn('[InstructorAway] Auto-clear failed (non-fatal):', err.message)
      } finally {
        autoClearingRef.current = false
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [away, now])

  // ── Change availability: 'available' | 'notify' | 'pause' ──
  const changeState = async (next) => {
    if (!away) return
    const prev = awayState(away, now)
    if (next === prev) return
    setSaving(true)
    try {
      if (next === 'available') {
        await goAvailable()
        toast.success('Away mode disabled — welcome back!')
        setAnnounce('You are now Available. Students can request help.')
        return
      }

      const blocks = next === 'pause'
      if (prev !== 'available') {
        // Already away — only switching between notify and pause.
        await upsertSetting('instructor_away_blocks_help', String(blocks))
        setAway(a => ({ ...a, blocksHelp: blocks }))
        await writeAudit('Change Instructor Away Mode', prev, next,
          blocks ? 'Help requests paused while away.' : 'Away notice only — help requests allowed.')
        toast.success(blocks ? 'Help requests paused' : 'Help requests allowed — students see the meeting notice')
        setAnnounce(blocks ? 'Help requests are paused.' : 'Help requests are allowed. Students see the meeting notice.')
        return
      }

      // Going Away from Available: set the end time first, then switch on,
      // so students never see Away without its end time.
      const until = awayUntilForPreset(effectivePreset, { now: new Date(), calendarRow }) || ''
      const typed = returnTime.trim()
      const label = typed || fakeUtcLabel(until)
      await upsertSetting('instructor_away_blocks_help', String(blocks))
      await upsertSetting('instructor_away_until', until)
      await upsertSetting('instructor_return_time', label)
      await upsertSetting('instructor_away_mode', 'true')
      setAway({ away: true, returnTime: label, blocksHelp: blocks, until })
      setReturnTime(label)
      setSavedReturnTime(label)
      setEndPreset(null)

      const endText = until ? `ends ${fakeUtcLabel(until)}` : 'no end time'
      await writeAudit('Enable Instructor Away Mode', 'false', 'true',
        `Instructor away mode enabled (${blocks ? 'help paused' : 'notify only'}, ${endText}). Return time: ${label || '(not set)'}`)
      toast.success(`${blocks ? 'Help paused' : 'Away mode enabled'}${label ? ' — returning at ' + label : ''}`)
      setAnnounce(`${blocks ? 'Help requests paused' : 'Away Mode on'}${until ? `, ends at ${fakeUtcLabel(until)}` : ', no end time'}.`)
    } catch (err) {
      toast.error('Failed to update away mode: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  // ── Pick an end-time preset ──
  // While away it applies immediately (and refreshes the shown return time);
  // while available it is remembered for the next time Away is switched on.
  const choosePreset = async (preset) => {
    if (preset === 'close' && !canUseClose) return
    setEndPreset(preset)
    if (!away?.away || awayState(away, now) === 'available') {
      setAnnounce(`Away will end ${preset === 'none' ? 'only when you switch back' : presetLabel(preset)}.`)
      return
    }
    setSaving(true)
    try {
      const until = awayUntilForPreset(preset, { now: new Date(), calendarRow }) || ''
      const label = until ? fakeUtcLabel(until) : returnTime.trim()
      await upsertSetting('instructor_away_until', until)
      if (until) {
        await upsertSetting('instructor_return_time', label)
        setReturnTime(label)
        setSavedReturnTime(label)
      }
      setAway(a => ({ ...a, until, returnTime: until ? label : a.returnTime }))
      await writeAudit('Change Instructor Away End Time', fakeUtcLabel(away.until) || '(none)', fakeUtcLabel(until) || '(none)',
        until ? `Away mode now ends at ${fakeUtcLabel(until)}.` : 'Away mode end time removed — stays on until switched off.')
      setAnnounce(until ? `Away Mode now ends at ${fakeUtcLabel(until)}.` : 'Away Mode has no end time.')
    } catch (err) {
      toast.error('Failed to update end time: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  function presetLabel(preset) {
    if (preset === 'close') return canUseClose ? `when the lab closes (${fakeUtcLabel(closeUntil)})` : 'when the lab closes'
    const p = AWAY_END_PRESETS.find(x => x.value === preset)
    return p ? `in ${p.label}` : ''
  }

  // ── Auto-save return-time (debounced) ──
  const saveReturnTime = async (val) => {
    setReturnTimeSaveState('saving')
    try {
      await upsertSetting('instructor_return_time', val)
      setSavedReturnTime(val)
      setReturnTimeSaveState('saved')
      setTimeout(() => setReturnTimeSaveState(s => s === 'saved' ? null : s), 2000)
    } catch (err) {
      setReturnTimeSaveState(null)
      toast.error('Failed to save return time: ' + err.message)
    }
  }

  const handleReturnTimeChange = (val) => {
    setReturnTime(val)
    if (returnTimeDebounceRef.current) clearTimeout(returnTimeDebounceRef.current)
    returnTimeDebounceRef.current = setTimeout(() => {
      const trimmed = val.trim()
      if (trimmed !== savedReturnTime) saveReturnTime(trimmed)
    }, 800)
  }

  // Flush on unmount
  useEffect(() => {
    return () => {
      if (returnTimeDebounceRef.current) {
        clearTimeout(returnTimeDebounceRef.current)
        const trimmed = returnTime.trim()
        if (trimmed !== savedReturnTime) {
          saveReturnTime(trimmed).catch(() => {})
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const isLoading = away === null
  const state = isLoading ? 'available' : awayState(away, now)
  const isAway = state !== 'available'
  const isPaused = state === 'pause'
  const endLabel = isAway ? fakeUtcLabel(away.until) : ''
  const backLabel = isAway ? awayReturnLabel(away) : ''

  const accent = isAway ? 'red' : 'gray'
  const pill = isPaused
    ? { tone: 'red', text: backLabel ? `Help paused · back ${backLabel}` : 'Help paused — In a meeting' }
    : isAway
      ? { tone: 'red', text: backLabel ? `Away · back ${backLabel}` : 'Away — In a meeting' }
      : { tone: 'gray', text: 'Available — In Lab' }

  // Which preset button shows as pressed: the one picked in this visit, or —
  // while away with no pick — none (the saved end time is shown as text).
  const pressedPreset = isAway ? endPreset : effectivePreset

  const endStatus = isAway
    ? (endLabel
        ? `Away Mode turns off automatically at ${endLabel}.`
        : 'No end time — Away Mode stays on until you switch back to Available.')
    : (effectivePreset === 'none'
        ? 'Next time you go Away it will have no end time.'
        : `Next time you go Away it will end ${presetLabel(effectivePreset)}.`)

  return (
    <SettingCard
      icon={Clock}
      title="Instructor Away Mode"
      accent={accent}
      pill={isLoading ? { tone: 'gray', text: 'Loading…' } : pill}
      footer={
        <>
          <Info size={13} className="settings-card-footer-icon" aria-hidden="true" />
          <span>
            {isAway
              ? (endLabel
                  ? `This turns off by itself at ${endLabel}. Switch to Available sooner if you are back early.`
                  : 'This will NOT auto-disable. Remember to toggle back to Available when you return from your meeting.')
              : 'Changes take effect immediately for all student help requests and the Lab Status kiosk.'}
          </span>
        </>
      }
    >
      <SettingRow
        id="setting-instructor_away_mode"
        label="Availability for student help"
        helper={
          isPaused
            ? 'Help requests are paused: the help button is locked and tells students when you will be back. Requests already open can still be cleared.'
            : isAway
              ? 'Students requesting help see a meeting notice but can still send requests. The Lab Status kiosk shows a red AWAY indicator.'
              : 'Choose Away when you step into a meeting. "Away – notify" lets students still ask; "Away – pause help" stops new requests until you are back.'
        }
        details={{
          what: 'Communicates your availability to students and can pause new help requests.',
          where: 'Help button and meeting banner on student-facing pages, the Lab Status kiosk and the TV Display.',
          effect: 'Away – notify: students see a meeting notice and can still ask for help. Away – pause help: the help button is locked with a message until you return or the end time passes. Instructors are not affected.',
        }}
      >
        <SegmentedToggle
          value={state}
          ariaLabel="Instructor availability"
          disabled={saving || isLoading}
          variant={isAway ? 'red' : 'green'}
          options={[
            { value: 'available', label: 'Available', icon: CheckCircle2 },
            { value: 'notify', label: 'Away – notify', icon: Clock },
            { value: 'pause', label: 'Away – pause help', icon: PauseCircle },
          ]}
          onChange={(v) => changeState(v)}
        />
        {saving && (
          <span className="settings-saved-indicator settings-saved-indicator--saving">
            <Loader2 size={11} className="animate-spin" aria-hidden="true" /> Saving…
          </span>
        )}
      </SettingRow>

      <SettingRow
        id="setting-instructor_away_until"
        label={<span id={presetsLabelId}>Away ends</span>}
        helper={endStatus}
      >
        <div
          role="group"
          aria-labelledby={presetsLabelId}
          style={{ display: 'flex', flexWrap: 'wrap', gap: 6, maxWidth: 420 }}
        >
          {AWAY_END_PRESETS.map(p => {
            const unavailable = p.value === 'close' && !canUseClose
            const pressed = pressedPreset === p.value
            const label = p.value === 'close' && canUseClose ? `${p.label} (${fakeUtcLabel(closeUntil)})` : p.label
            return (
              <button
                key={String(p.value)}
                type="button"
                aria-pressed={pressed}
                aria-disabled={unavailable || undefined}
                disabled={saving || isLoading}
                title={unavailable ? 'The lab has no closing time still ahead today' : undefined}
                aria-label={unavailable ? `${p.label} — not available, the lab has no closing time still ahead today` : undefined}
                onClick={() => { if (!unavailable) choosePreset(p.value) }}
                className="focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-1"
                style={{
                  minHeight: 44, minWidth: 44, padding: '8px 12px',
                  borderRadius: 8, fontSize: '0.8rem', fontWeight: 600,
                  fontFamily: 'inherit',
                  border: `1px solid ${pressed ? '#1c7ed6' : '#dee2e6'}`,
                  background: pressed ? '#1c7ed6' : 'white',
                  color: pressed ? 'white' : (unavailable ? '#868e96' : '#343a40'),
                  cursor: unavailable ? 'not-allowed' : 'pointer',
                  opacity: unavailable ? 0.6 : 1,
                  textDecoration: unavailable ? 'line-through' : 'none',
                }}
              >
                {label}
              </button>
            )
          })}
        </div>
      </SettingRow>

      <SettingRow
        id="setting-instructor_return_time"
        label="Expected Return Time"
        labelFor={returnTimeId}
        helper="Optional. Free-form text shown alongside the away notice (e.g. &quot;2:30 PM&quot;). Picking an end time fills this in. Auto-saves as you type."
      >
        <DebouncedInput
          id={returnTimeId}
          type="text"
          value={returnTime}
          onChange={handleReturnTimeChange}
          placeholder="e.g. 2:30 PM"
          maxLength={20}
          className="settings-input--time"
          aria-label="Expected return time"
        />
        <SavedIndicator state={returnTimeSaveState} />
      </SettingRow>

      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announce}</span>
    </SettingCard>
  )
}
// ═══════════════════════════════════════════════════════════════════════════════
// TV DISPLAYS — "Reload TVs now"
// ═══════════════════════════════════════════════════════════════════════════════
// The TV Display no longer polls for new versions. Pressing the button writes
// the current time (real UTC, Convention B) to settings.tv_reload_requested_at;
// every TV listening on realtime sees the change and reloads within a few
// seconds, picking up whatever is deployed. TVs also still reload at midnight.
// The key is readable by the logged-out TV (migration 20261015_tv_reload_signal).

const TV_RELOAD_KEY = 'tv_reload_requested_at'
const TV_RELOAD_COOLDOWN_MS = 15_000   // stops an accidental double press

function formatReloadTime(iso) {
  const d = iso ? new Date(iso) : null
  if (!d || isNaN(d.getTime())) return ''
  return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

function TVReloadCard() {
  const { profile } = useAuth()
  const [last, setLast] = useState(undefined)     // undefined = loading, null = never sent
  const [sending, setSending] = useState(false)
  const [coolingDown, setCoolingDown] = useState(false)
  const [status, setStatus] = useState('')
  const cooldownRef = useRef(null)
  const userName = profile ? `${profile.first_name} ${(profile.last_name || '').charAt(0)}.` : ''

  const fetchLast = useCallback(async () => {
    try {
      const row = mustData(await supabase
        .from('settings')
        .select('setting_value, updated_by')
        .eq('setting_key', TV_RELOAD_KEY)
        .maybeSingle(), 'settings.select')
      setLast(row?.setting_value ? { at: row.setting_value, by: row.updated_by || '' } : null)
    } catch {
      setLast(null)
    }
  }, [])

  useEffect(() => { fetchLast() }, [fetchLast])

  useEffect(() => {
    const channelId = `tv-reload-card-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const unsubscribe = subscribeWithReconnect(channelId, ch => ch
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'settings',
        filter: `setting_key=eq.${TV_RELOAD_KEY}`,
      }, (payload) => {
        const v = payload.new?.setting_value
        if (v) setLast({ at: v, by: payload.new?.updated_by || '' })
      }), { onReconnect: fetchLast })
    return () => { unsubscribe() }
  }, [fetchLast])

  useEffect(() => () => clearTimeout(cooldownRef.current), [])

  const sendReload = async () => {
    if (sending || coolingDown) return
    setSending(true)
    setStatus('Sending reload…')
    const now = new Date().toISOString()
    try {
      const rows = mustData(await supabase
        .from('settings')
        .update({ setting_value: now, updated_at: now, updated_by: userName })
        .eq('setting_key', TV_RELOAD_KEY)
        .select('setting_key'), 'settings.update')
      if (!rows || rows.length === 0) {
        const inserted = mustData(await supabase
          .from('settings')
          .insert({
            setting_key: TV_RELOAD_KEY,
            setting_value: now,
            description: 'Set by Settings → TV Displays → Reload TVs now. TV Displays reload when this changes.',
            category: 'System',
            updated_at: now,
            updated_by: userName,
          })
          .select('setting_key'), 'settings.insert')
        if (!inserted || inserted.length === 0) throw new Error('The reload request was not saved.')
      }
      setLast({ at: now, by: userName })

      try {
        await supabase.from('audit_log').insert({
          user_email: profile?.email || 'unknown',
          user_name: profile ? `${profile.first_name} ${profile.last_name}` : 'Unknown',
          action: 'Reload TV Displays',
          entity_type: 'Setting',
          entity_id: TV_RELOAD_KEY,
          field_changed: TV_RELOAD_KEY,
          new_value: now,
          details: 'Sent a reload to every TV Display.',
        })
      } catch (auditErr) {
        console.warn('[TVReload] Audit log failed (non-fatal):', auditErr.message)
      }

      const msg = `Reload sent at ${formatReloadTime(now)}. TV Displays will reload within a few seconds.`
      setStatus(msg)
      toast.success('Reload sent to TV Displays')
      setCoolingDown(true)
      clearTimeout(cooldownRef.current)
      cooldownRef.current = setTimeout(() => setCoolingDown(false), TV_RELOAD_COOLDOWN_MS)
    } catch (err) {
      const msg = `Reload not sent: ${err?.message || 'unknown error'}`
      setStatus(msg)
      toast.error(msg)
    } finally {
      setSending(false)
    }
  }

  const pill = last === undefined
    ? { tone: 'gray', text: 'Loading…' }
    : last
      ? { tone: 'gray', text: `Last sent ${formatReloadTime(last.at)}` }
      : { tone: 'gray', text: 'Never sent' }

  return (
    <SettingCard
      icon={Monitor}
      title="TV Displays"
      accent="gray"
      pill={pill}
      footer={
        <>
          <Info size={13} className="settings-card-footer-icon" aria-hidden="true" />
          <span>TVs no longer check for updates on their own. They reload when you press this button, and every night at midnight.</span>
        </>
      }
    >
      <SettingRow
        id="setting-tv_reload_requested_at"
        label="Reload TVs now"
        helper={
          last
            ? `Last sent ${formatReloadTime(last.at)}${last.by ? ' by ' + last.by : ''}. Use after pushing a change you want on the TVs right away.`
            : 'Use after pushing a change you want on the TVs right away.'
        }
        details={{
          what: 'Makes every open TV Display reload so it loads the latest deployed version.',
          where: 'TV Display page (/tv-display) on every screen that has it open.',
          effect: 'Each TV goes dark for a moment and comes back on the latest version, within a few seconds. Nothing else is affected; Lab Status and Time Clock keep their own update check.',
        }}
      >
        <button
          type="button"
          onClick={sendReload}
          disabled={sending || coolingDown || last === undefined}
          className="inline-flex items-center gap-2 px-4 py-2.5 min-h-[44px] bg-brand-600 text-white text-sm font-medium rounded-lg hover:bg-brand-700 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2"
        >
          {sending
            ? <Loader2 size={16} className="animate-spin" aria-hidden="true" />
            : <RefreshCw size={16} aria-hidden="true" />}
          {sending ? 'Sending…' : coolingDown ? 'Reload sent' : 'Reload TVs now'}
        </button>
        <span className="sr-only" role="status" aria-live="polite">{status}</span>
      </SettingRow>
      {/* Raspberry Pi check-ins: status + restart / reboot (2026-11-24) */}
      <KioskDisplayStatus />
    </SettingCard>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// GENERAL SETTINGS — auto-grouped by category, auto-saved on change
// ═══════════════════════════════════════════════════════════════════════════════

function GeneralSettings() {
  const { settings, loading, refresh } = useSettings()
  const actions = useSettingsActions()
  const [edits, setEdits] = useState({})

  // Wrap updateSetting for the auto-save hook (silent toasts)
  const saveFn = useCallback(async (key, value) => {
    const meta = SETTING_META[key]
    return await actions.updateSetting(key, value, {
      silent: true,
      category: meta?.category,
      description: meta?.desc,
    })
  }, [actions])

  const { queueSave, flushSave, saveState, pendingValuesRef } = useAutoSave(saveFn)

  // Sync edits from server, but DON'T clobber pending in-flight edits.
  useEffect(() => {
    setEdits(prev => {
      const next = {}
      settings.forEach(s => {
        // If this key has a pending save, keep the local value
        if (pendingValuesRef.current[s.setting_key] !== undefined) {
          next[s.setting_key] = prev[s.setting_key] ?? String(s.setting_value ?? '')
          return
        }
        let val = s.setting_value ?? ''
        if (SETTING_META[s.setting_key]?.type === 'date' && val) {
          val = String(val).substring(0, 10)
        }
        next[s.setting_key] = String(val)
      })
      return next
    })
  }, [settings, pendingValuesRef])

  const handleChange = (key, value) => {
    setEdits(prev => ({ ...prev, [key]: value }))
    queueSave(key, value)
  }

  // Group settings by category, applying the existing skip list
  // Some settings live in 'System' category but have their own dedicated UI
  // cards above (LabAccessModeCard, InstructorAwayCard) — skip those keys
  // so they don't render as raw rows in the System group.
  const SETTINGS_HANDLED_BY_DEDICATED_CARDS = new Set([
    'lab_access_mode',         // → LabAccessModeCard (top of tab)
    'maintenance_start_at',    // → LabAccessModeCard → MaintenanceScheduler
    'maintenance_end_at',      // → LabAccessModeCard → MaintenanceScheduler
    'maintenance_message',     // → LabAccessModeCard → MaintenanceScheduler
    'maintenance_notice_days', // → LabAccessModeCard → MaintenanceScheduler
    'instructor_away_mode',    // → InstructorAwayCard (top of tab)
    'instructor_return_time',  // → InstructorAwayCard (top of tab)
    'instructor_away_blocks_help', // → InstructorAwayCard (Away – pause help)
    'instructor_away_until',   // → InstructorAwayCard (Away ends presets)
    'tv_reload_requested_at',  // → TVReloadCard (top of tab) — written by its button, not edited
    'accountability_last_sweep', // set automatically by the Dashboard alert sweep — not user-editable
  ])
  const groups = useMemo(() => {
    const g = {}
    settings.forEach(s => {
      // Per-key skip — handled by a dedicated card above
      if (SETTINGS_HANDLED_BY_DEDICATED_CARDS.has(s.setting_key)) return
      const cat = s.category || 'General'
      // Skip categories managed elsewhere
      if (cat === 'Storage') return            // Retired Google Drive folder IDs
      if (cat === 'Evaluation') return         // Managed on the WOC Ratio page
      if (cat === 'PM') return                 // Auto-synced by Lab Access Mode
      if (cat === 'Weekly Labs') return        // Managed on the Weekly Labs tab
      if (cat === 'SOPs') return               // Managed on the SOPs page (Manage SOP Template modal)
      if (cat === 'program_cost') return       // Managed on the Program Cost page
      if (cat === 'program_revisions') return  // Managed via the Course Revision gear icon
      if (cat === 'course_proposals') return   // Managed via the New Course Proposal gear icon
      if (cat === 'course_revisions') return   // Managed via the Course Revision gear icon
      if (cat === 'Dashboard') return          // Managed on the Dashboard tab
      if (!g[cat]) g[cat] = []
      g[cat].push(s)
    })
    return g
  }, [settings])

  if (loading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading settings…</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* Critical mode toggles always at top */}
      <LabAccessModeCard />
      <InstructorAwayCard />
      <TVReloadCard />

      {/* Auto-grouped category cards */}
      {Object.entries(groups).map(([category, items]) => {
        const CatIcon = CATEGORY_ICONS[category] || Sliders
        return (
          <SettingCard key={category} icon={CatIcon} title={category}>
            {items.map(s => (
              <GeneralSettingRow
                key={s.setting_key}
                setting={s}
                value={edits[s.setting_key]}
                onChange={(v) => handleChange(s.setting_key, v)}
                onBlur={() => flushSave(s.setting_key)}
                saveState={saveState[s.setting_key]}
              />
            ))}
          </SettingCard>
        )
      })}

      {/* Deployment build info (read-only) */}
      <BuildInfoCard />

      {settings.length === 0 && (
        <div className="settings-empty">
          <AlertCircle size={32} className="settings-empty-icon mx-auto" aria-hidden="true" />
          <p className="settings-empty-text">No settings configured yet. Run the migration SQL to seed default settings.</p>
        </div>
      )}
    </div>
  )
}

// One row inside the General-tab category cards
function GeneralSettingRow({ setting, value, onChange, onBlur, saveState }) {
  const meta = SETTING_META[setting.setting_key] || {}
  const inputType = meta.type || 'text'
  const label = meta.label || setting.setting_key
  const helper = meta.desc || setting.description || ''
  const inputId = `setting-input-${setting.setting_key}`

  // ── Custom day-of-week picker for lab_visible_days ──
  if (setting.setting_key === 'lab_visible_days') {
    const DAY_LABELS = ['S', 'M', 'T', 'W', 'Th', 'F', 'S']
    const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    const currentDays = (value || '').split(',').map(d => parseInt(d.trim())).filter(d => !isNaN(d))

    const toggleDay = (dayNum) => {
      const next = currentDays.includes(dayNum)
        ? currentDays.filter(d => d !== dayNum)
        : [...currentDays, dayNum].sort((a, b) => a - b)
      onChange(next.join(','))
    }

    return (
      <SettingRow
        id={`setting-${setting.setting_key}`}
        label={label}
        helper={helper}
        details={meta.details}
      >
        <div className="settings-day-picker" role="group" aria-label="Lab open days">
          {DAY_LABELS.map((dayLabel, idx) => (
            <button
              key={idx}
              type="button"
              className="settings-day-btn"
              aria-pressed={currentDays.includes(idx)}
              aria-label={DAY_NAMES[idx]}
              onClick={() => toggleDay(idx)}
            >
              {dayLabel}
            </button>
          ))}
        </div>
        <SavedIndicator state={saveState} />
      </SettingRow>
    )
  }

  // ── On/Off toggle for the help request server rules (kill switch) ──
  if (setting.setting_key === 'help_server_rules') {
    const on = String(value ?? 'true') !== 'false'
    return (
      <SettingRow
        id={`setting-${setting.setting_key}`}
        label={label}
        helper={helper}
        details={meta.details}
      >
        <SegmentedToggle
          value={on ? 'true' : 'false'}
          ariaLabel="Help request server rules"
          variant={on ? 'green' : 'orange'}
          options={[
            { value: 'true', label: 'On', icon: CheckCircle2 },
            { value: 'false', label: 'Off', icon: X },
          ]}
          onChange={(v) => onChange(v)}
        />
        <SavedIndicator state={saveState} />
      </SettingRow>
    )
  }

  // ── Standard text/number/date/email input ──
  const inputClass =
    inputType === 'number' ? 'settings-input--num' :
    inputType === 'date'   ? 'settings-input--date' :
    inputType === 'email'  ? 'settings-input--email' :
                             'settings-input--text'

  return (
    <SettingRow
      id={`setting-${setting.setting_key}`}
      label={label}
      labelFor={inputId}
      helper={helper}
      details={meta.details}
    >
      <DebouncedInput
        id={inputId}
        type={inputType}
        value={value ?? ''}
        onChange={onChange}
        onBlur={onBlur}
        className={inputClass}
      />
      <SavedIndicator state={saveState} />
    </SettingRow>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// DASHBOARD SETTINGS — instructor dashboard defaults
// ═══════════════════════════════════════════════════════════════════════════════

function DashboardSettings() {
  const { profile } = useAuth()
  const userName = profile ? `${profile.first_name} ${(profile.last_name || '').charAt(0)}.` : ''
  const [values, setValues] = useState({
    dashboard_day_view_expanded: null,
    dashboard_temp_access_expanded: null,
  })
  const [saveState, setSaveState] = useState({})  // key -> 'saving' | 'saved'

  // ── Fetch current values ──
  const fetchDefaults = useCallback(async () => {
    try {
      const data = mustData(await supabase
        .from('settings')
        .select('setting_key, setting_value')
        .in('setting_key', ['dashboard_day_view_expanded', 'dashboard_temp_access_expanded']), 'settings.select')
      const get = (key, fallback) => {
        const row = (data || []).find(r => r.setting_key === key)
        return row ? row.setting_value === 'true' : fallback
      }
      setValues({
        dashboard_day_view_expanded: get('dashboard_day_view_expanded', true),
        dashboard_temp_access_expanded: get('dashboard_temp_access_expanded', false),
      })
    } catch {
      setValues({
        dashboard_day_view_expanded: true,
        dashboard_temp_access_expanded: false,
      })
    }
  }, [])

  useEffect(() => { fetchDefaults() }, [fetchDefaults])

  // Realtime sync
  useEffect(() => {
    const channelId = `dash-settings-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
    const ch = subscribeWithReconnect(channelId, ch => ch
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'settings',
        filter: 'setting_key=eq.dashboard_day_view_expanded',
      }, (p) => { if (p.new?.setting_value !== undefined) setValues(v => ({ ...v, dashboard_day_view_expanded: p.new.setting_value === 'true' })) })
      .on('postgres_changes', {
        event: '*', schema: 'public', table: 'settings',
        filter: 'setting_key=eq.dashboard_temp_access_expanded',
      }, (p) => { if (p.new?.setting_value !== undefined) setValues(v => ({ ...v, dashboard_temp_access_expanded: p.new.setting_value === 'true' })) }))
    return () => ch()
  }, [])

  const applyToggle = async (key, newVal) => {
    setSaveState(prev => ({ ...prev, [key]: 'saving' }))
    try {
      const { data: rows, error } = await supabase
        .from('settings')
        .update({ setting_value: String(newVal), updated_at: new Date().toISOString(), updated_by: userName })
        .eq('setting_key', key)
        .select()
      if (error) throw error
      if (!rows || rows.length === 0) {
        const descs = {
          dashboard_day_view_expanded:    'Whether the Day View card is expanded by default on the instructor dashboard',
          dashboard_temp_access_expanded: 'Whether the Active Temp Access card is expanded by default on the instructor dashboard',
        }
        await supabase.from('settings').insert({
          setting_key: key,
          setting_value: String(newVal),
          description: descs[key] || '',
          category: 'Dashboard',
          updated_at: new Date().toISOString(),
          updated_by: userName,
        })
      }
      setValues(v => ({ ...v, [key]: newVal }))
      setSaveState(prev => ({ ...prev, [key]: 'saved' }))
      setTimeout(() => setSaveState(prev => {
        if (prev[key] !== 'saved') return prev
        const next = { ...prev }; delete next[key]; return next
      }), 2000)
    } catch (err) {
      setSaveState(prev => { const next = { ...prev }; delete next[key]; return next })
      toast.error('Failed to save: ' + err.message)
    }
  }

  const isLoading = values.dashboard_day_view_expanded === null || values.dashboard_temp_access_expanded === null

  if (isLoading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading dashboard settings…</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <SettingCard
        icon={LayoutDashboard}
        title="Instructor Dashboard — Default Layout"
        footer={
          <>
            <Info size={13} className="settings-card-footer-icon" aria-hidden="true" />
            <span>
              These settings control the <strong>initial</strong> state on first load. Once an instructor manually
              expands or collapses a card, their preference is saved in their browser and takes priority over this
              setting for that device. Clearing browser data or using a new device will reset back to these defaults.
            </span>
          </>
        }
      >
        {DASHBOARD_SETTINGS.map(s => (
          <SettingRow
            key={s.key}
            id={`setting-${s.key}`}
            label={s.label}
            helper={s.desc}
            details={s.details}
          >
            <SegmentedToggle
              value={values[s.key] ? 'expanded' : 'collapsed'}
              ariaLabel={s.label}
              options={[
                { value: 'expanded', label: 'Expanded' },
                { value: 'collapsed', label: 'Collapsed' },
              ]}
              onChange={(v) => applyToggle(s.key, v === 'expanded')}
            />
            <SavedIndicator state={saveState[s.key]} />
          </SettingRow>
        ))}
      </SettingCard>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// WEEKLY LABS SETTINGS — Per-class reminders with markdown + history
//
// Reminders are stored in the `weekly_reminders` table:
//   • One global row (class_id IS NULL) shown to ALL students
//   • Plus one optional row per active class, shown only to students in it
//
// Every save appends to `reminder_history` (auto-pruned to last 100 per scope).
// Markdown rendering uses react-markdown + remark-gfm — see the popup in
// src/components/AllDoneModal.jsx (opened from Time Cards) for the matching
// student-facing renderer.
// ═══════════════════════════════════════════════════════════════════════════════

// ─── Auto-grow textarea hook ────────────────────────────────────────────────
// useLayoutEffect (not useEffect) runs synchronously after DOM mutation but
// BEFORE the browser paints — so the textarea is never visibly resized in two
// steps. Without this, fast typing can cause a momentary "collapse to auto"
// flash between paints.
function useAutoGrowTextarea(value, ref, { min = 200, max = 400 } = {}) {
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    const target = Math.min(Math.max(el.scrollHeight + 2, min), max)
    el.style.height = `${target}px`
    el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden'
  }, [value, ref, min, max])
}

// ─── Shared markdown preview (matches the modal renderer) ───────────────────
function ReminderMarkdownPreview({ text, className = '' }) {
  if (!text || !text.trim()) return null
  return (
    <div className={`reminder-markdown ${className}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              className="underline text-amber-900 hover:text-amber-950 focus-visible:ring-2 focus-visible:ring-amber-600 rounded"
            >
              {children}
            </a>
          ),
          ul: ({ children }) => <ul className="list-disc pl-5 my-1 space-y-0.5">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 my-1 space-y-0.5">{children}</ol>,
          p: ({ children }) => <p className="mb-1.5 last:mb-0 leading-snug">{children}</p>,
          code: ({ children }) => (
            <code className="px-1 py-0.5 rounded bg-amber-100/60 text-[0.85em] font-mono">{children}</code>
          ),
          h1: ({ children }) => <p className="font-bold text-base mb-1.5">{children}</p>,
          h2: ({ children }) => <p className="font-bold text-sm mb-1">{children}</p>,
          h3: ({ children }) => <p className="font-semibold text-sm mb-1">{children}</p>,
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

// ─── Editor pane for a single scope (global or one class) ───────────────────
// Self-contained: owns its message buffer, debounced auto-save, and on-unmount
// flush. Keyed by scope at the parent so switching tabs remounts cleanly.
//
// CURSOR-JUMP FIX (v3.7.5):
//   `savedMessage` was previously useState — which meant the sync effect's dep
//   list `[initialMessage, savedMessage]` would re-fire whenever WE updated
//   savedMessage from persist(). In the gap between our own `setSavedMessage`
//   and the realtime echo arriving with a fresh `initialMessage`, the effect
//   would clobber the textarea value with a STALE initialMessage for one paint,
//   reassigning the DOM value and jumping the cursor to the end.
//
//   Fix: `savedMessage` becomes a ref (no render, no dep tracking). The sync
//   effect now ONLY runs when `initialMessage` truly changes (real external
//   input — another tab or instructor), never as a side-effect of our own save.
//   `messageRef` mirrors `message` so the unmount-flush closure stays current.
function ReminderEditor({ scope, initialMessage, onSave }) {
  const [message, setMessage] = useState(initialMessage || '')
  const [saveState, setSaveState] = useState(null)
  const savedMessageRef = useRef(initialMessage || '')  // last persisted value
  const messageRef = useRef(initialMessage || '')        // mirror of `message`
  const debounceRef = useRef(null)
  const textareaRef = useRef(null)
  const messageId = useId()
  const helpId = useId()
  const previewId = useId()
  const statusLiveId = useId()

  useAutoGrowTextarea(message, textareaRef, { min: 200, max: 400 })

  // Keep messageRef in lock-step with message so unmount cleanup always reads
  // the latest typed value (no stale closure).
  useEffect(() => { messageRef.current = message }, [message])

  // Re-sync when initialMessage actually changes — typically from realtime
  // (another tab/instructor edited the same reminder). Guarded against:
  //   • user is mid-edit (debounceRef.current is set)
  //   • the value is already what we last saved (no-op)
  // Deps intentionally exclude savedMessageRef (ref → not a dep), so our own
  // persist() does NOT re-trigger this and clobber the user's input.
  useEffect(() => {
    const incoming = initialMessage || ''
    if (debounceRef.current) return
    if (incoming === savedMessageRef.current) return
    savedMessageRef.current = incoming
    setMessage(incoming)
  }, [initialMessage])

  const persist = useCallback(async (val) => {
    setSaveState('saving')
    try {
      await onSave(scope.classId, val, scope.label)
      savedMessageRef.current = val.trim()
      setSaveState('saved')
      setTimeout(() => setSaveState(s => s === 'saved' ? null : s), 2000)
    } catch {
      setSaveState(null)
      // toast already shown by hook
    }
  }, [onSave, scope.classId, scope.label])

  const handleChange = (val) => {
    setMessage(val)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null
      if (val.trim() !== savedMessageRef.current.trim()) persist(val)
    }, 800)
  }

  // Flush on unmount (tab switch or page leave). Uses refs so we always read
  // the current message + savedMessage without re-running this effect.
  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
        debounceRef.current = null
        const finalVal = messageRef.current
        if (finalVal.trim() !== savedMessageRef.current.trim()) {
          persist(finalVal).catch(() => {})
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const isGlobal = scope.classId === null

  return (
    <div role="tabpanel" aria-labelledby={`scope-tab-${scope.key}`}>
      <p className="text-xs text-surface-500 leading-relaxed mb-2">
        {isGlobal ? (
          <>
            This message appears in the <strong>Mark All Done</strong> popup for{' '}
            <strong>every student</strong>, regardless of class. Use it for program-wide reminders.
          </>
        ) : (
          <>
            This message appears in the <strong>Mark All Done</strong> popup only for students
            enrolled in <strong>{scope.label}</strong>. Use it for class-specific reminders.
          </>
        )}{' '}
        Supports markdown — <code className="text-[11px] px-1 rounded bg-surface-100">**bold**</code>,
        {' '}<code className="text-[11px] px-1 rounded bg-surface-100">- bullets</code>, links, etc.
        Auto-saves as you type.
      </p>

      {/* Live student-facing preview */}
      {message.trim() && (
        <div
          className="flex items-start gap-2 px-3 py-2.5 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900 mb-3"
          role="region"
          aria-label="Student preview"
          id={previewId}
        >
          <AlertTriangle size={15} className="flex-shrink-0 mt-0.5 text-amber-500" aria-hidden="true" />
          <div className="flex-1 min-w-0">
            <div className="text-[10px] uppercase tracking-wide font-bold text-amber-700 mb-1">
              Student preview
            </div>
            <ReminderMarkdownPreview text={message} className="text-sm" />
          </div>
        </div>
      )}

      <label htmlFor={messageId} className="text-xs font-semibold text-surface-500 mb-1.5 block">
        Reminder Message {isGlobal ? '(global)' : `for ${scope.courseId || scope.label}`}
      </label>
      <textarea
        ref={textareaRef}
        id={messageId}
        value={message}
        onChange={e => handleChange(e.target.value)}
        placeholder={isGlobal
          ? "e.g. **Final week!** Please make sure your tools are returned.\n\n- Sign out of your kiosk\n- Return PPE to bin"
          : `Reminders specific to ${scope.label}…\n\nSupports **bold**, *italic*, [links](https://example.com), and bullet lists.`}
        rows={8}
        className="settings-input"
        maxLength={1500}
        style={{ minHeight: '200px', resize: 'none', lineHeight: '1.5' }}
        aria-describedby={[helpId, message.trim() ? previewId : null, statusLiveId].filter(Boolean).join(' ')}
      />
      <p id={helpId} className="sr-only">
        This message will appear in the Mark All Done popup. Markdown formatting is supported.
        Press Enter twice to create a blank line between messages.
      </p>
      {/* Screen-reader-only live region: announces save progress without
          duplicating the visual SavedIndicator. Avoids reading "Saved" twice. */}
      <div id={statusLiveId} role="status" aria-live="polite" className="sr-only">
        {saveState === 'saving' && 'Saving reminder'}
        {saveState === 'saved' && 'Reminder saved'}
      </div>
      <div className="flex justify-between items-center mt-1">
        <span className="text-[10px] text-surface-400" aria-live="polite">
          {message.length}/1500 characters
        </span>
        <div className="flex items-center gap-3">
          {message.trim() && (
            <button
              type="button"
              onClick={() => handleChange('')}
              className="text-[11px] text-surface-400 hover:text-red-500 transition-colors focus-visible:ring-2 focus-visible:ring-red-400 rounded px-1 min-h-[44px]"
            >
              Clear message
            </button>
          )}
          <SavedIndicator state={saveState} />
        </div>
      </div>
    </div>
  )
}

// ─── Tab strip with proper ARIA for WCAG 2.1 AA ─────────────────────────────
function ScopeTabStrip({ scopes, activeKey, onChange, reminderByScope, perStudentCountByScope = {} }) {
  const listRef = useRef(null)

  // Arrow / Home / End keyboard navigation per WAI-ARIA Authoring Practices
  const handleKeyDown = (e, idx) => {
    let nextIdx = null
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % scopes.length
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + scopes.length) % scopes.length
    else if (e.key === 'Home') nextIdx = 0
    else if (e.key === 'End') nextIdx = scopes.length - 1
    if (nextIdx !== null) {
      e.preventDefault()
      onChange(scopes[nextIdx].key)
      const tabs = listRef.current?.querySelectorAll('[role="tab"]')
      tabs?.[nextIdx]?.focus()
    }
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label="Reminder scope"
      className="flex gap-1 overflow-x-auto pb-2 -mb-px border-b border-surface-200 settings-tab-strip"
    >
      {scopes.map((s, idx) => {
        const active = s.key === activeKey
        const hasReminder = !!reminderByScope[s.key]
        const perStudentCount = perStudentCountByScope[s.key] || 0
        const isGlobal = s.classId === null
        return (
          <button
            key={s.key}
            id={`scope-tab-${s.key}`}
            role="tab"
            type="button"
            aria-selected={active}
            aria-controls={`scope-panel-${s.key}`}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(s.key)}
            onKeyDown={e => handleKeyDown(e, idx)}
            className={`relative flex items-center gap-1.5 px-3 py-2 rounded-t-md text-xs font-semibold whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              active
                ? 'bg-indigo-50 text-indigo-700 border-b-2 border-indigo-600 -mb-px'
                : 'text-surface-600 hover:text-surface-900 hover:bg-surface-50'
            }`}
          >
            {isGlobal ? (
              <Globe size={12} aria-hidden="true" />
            ) : (
              <BookOpen size={12} aria-hidden="true" />
            )}
            <span>{s.label}</span>
            {/* Indicators are wrapped in a labelled <span> (not relying on color
                or shape alone) so screen readers announce exactly what's set —
                WCAG 1.4.1. A solid dot = class-level reminder; a person glyph =
                per-student messages exist. Both can show when both are set. */}
            {hasReminder && (
              <span
                role="img"
                aria-label="Class reminder set"
                title="Class reminder set"
                className="inline-flex flex-shrink-0"
              >
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full ${
                    active ? 'bg-indigo-600' : 'bg-amber-500'
                  }`}
                />
              </span>
            )}
            {perStudentCount > 0 && (
              <span
                role="img"
                aria-label={`${perStudentCount} per-student message${perStudentCount === 1 ? '' : 's'} set`}
                title={`${perStudentCount} per-student message${perStudentCount === 1 ? '' : 's'} set`}
                className="inline-flex flex-shrink-0"
              >
                <UserCircle
                  size={12}
                  aria-hidden="true"
                  className={active ? 'text-indigo-600' : 'text-amber-500'}
                />
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}

// ─── Per-Student Reminders ──────────────────────────────────────────────────
/**
 * PerStudentReminders — appears inside each class tab below the class message
 * editor. Lists per-student override messages for THIS class, with auto-save
 * and Add-on-demand creation.
 *
 * Add flow:
 *   1. Click "+ Add per-student message" → dropdown of enrolled students who
 *      don't already have an override
 *   2. Pick a student → an empty card appears immediately AND a placeholder
 *      row is persisted by typing (no row exists in DB until first save)
 *
 * Delete flow:
 *   • Click × on a card → calls onSave(classId, '', label, userEmail), which
 *     setReminder() treats as "blank message → DELETE row"
 *   • Blanking the textarea has the same effect on blur
 *
 * Realtime: parent (WeeklyLabsSettings) already subscribes to weekly_reminders
 * via useWeeklyReminders(), so new/edited/deleted rows flow in via props.
 */
function PerStudentReminders({ classId, classLabel, reminders, onSave }) {
  const { students, loading: studentsLoading } = useStudentsInClass(classId)
  const [adding, setAdding] = useState(false)        // shows the dropdown when true
  const [pickerValue, setPickerValue] = useState('') // controlled select
  // Locally-added emails that don't yet have a DB row (so the empty card renders)
  const [draftEmails, setDraftEmails] = useState([])
  const addButtonRef = useRef(null)
  const pickerRef = useRef(null)

  // Existing per-student rows for this class
  const existing = useMemo(
    () => (reminders || [])
      .filter(r => r.class_id === classId && r.user_email)
      .filter(r => r.message && r.message.trim()),
    [reminders, classId]
  )

  // Clean up draft emails once their row arrives via realtime
  useEffect(() => {
    if (draftEmails.length === 0) return
    const persistedEmails = new Set(existing.map(r => r.user_email))
    const stillDraft = draftEmails.filter(e => !persistedEmails.has(e))
    if (stillDraft.length !== draftEmails.length) {
      setDraftEmails(stillDraft)
    }
  }, [existing, draftEmails])

  // Cards = persisted rows + drafts (deduplicated; drafts get an empty message)
  const cards = useMemo(() => {
    const out = []
    const seen = new Set()
    existing.forEach(r => {
      const stu = students.find(s => s.email === r.user_email)
      out.push({
        userEmail: r.user_email,
        student: stu || null,
        message: r.message,
        isDraft: false,
      })
      seen.add(r.user_email)
    })
    draftEmails.forEach(email => {
      if (seen.has(email)) return
      const stu = students.find(s => s.email === email)
      out.push({
        userEmail: email,
        student: stu || null,
        message: '',
        isDraft: true,
      })
      seen.add(email)
    })
    // Sort by last name then first name to match useStudentsInClass ordering
    return out.sort((a, b) => {
      const aLast = (a.student?.last_name || '').toLowerCase()
      const bLast = (b.student?.last_name || '').toLowerCase()
      if (aLast !== bLast) return aLast.localeCompare(bLast)
      return (a.student?.first_name || '').toLowerCase()
        .localeCompare((b.student?.first_name || '').toLowerCase())
    })
  }, [existing, draftEmails, students])

  // Available students for the picker = enrolled minus those already with a card
  const availableStudents = useMemo(() => {
    const taken = new Set(cards.map(c => c.userEmail))
    return students.filter(s => !taken.has(s.email))
  }, [students, cards])

  const openPicker = () => {
    setPickerValue('')
    setAdding(true)
    // Focus the select after it renders
    setTimeout(() => pickerRef.current?.focus(), 50)
  }

  const cancelPicker = () => {
    setAdding(false)
    setPickerValue('')
    // Return focus to the add button
    setTimeout(() => addButtonRef.current?.focus(), 50)
  }

  const addDraft = (email) => {
    if (!email) return
    setDraftEmails(prev => prev.includes(email) ? prev : [...prev, email])
    setAdding(false)
    setPickerValue('')
  }

  const removeDraft = (email) => {
    setDraftEmails(prev => prev.filter(e => e !== email))
  }

  return (
    <section
      className="mt-6 border-t border-surface-200 pt-5"
      aria-labelledby={`ps-heading-${classId}`}
    >
      <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
        <h3
          id={`ps-heading-${classId}`}
          className="text-sm font-semibold text-surface-900 flex items-center gap-2"
        >
          <UserCircle size={15} className="text-indigo-600" aria-hidden="true" />
          Per-Student Messages
          {cards.length > 0 && (
            <span className="text-xs font-medium text-surface-500">({cards.length})</span>
          )}
        </h3>

        {!adding && (
          <button
            ref={addButtonRef}
            type="button"
            onClick={openPicker}
            disabled={studentsLoading || availableStudents.length === 0}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[32px] text-xs font-semibold text-indigo-600 hover:text-indigo-700 hover:bg-indigo-50 rounded-md border border-indigo-200 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-400 transition-colors"
            aria-describedby={availableStudents.length === 0 ? `ps-no-students-${classId}` : undefined}
          >
            <UserPlus size={13} aria-hidden="true" />
            Add per-student message
          </button>
        )}
      </div>

      <p className="text-xs text-surface-500 leading-relaxed mb-3">
        Personal messages shown to specific students in <strong>{classLabel}</strong>.
        Each appears as its own card in <em>Mark All Done</em> with an independent
        acknowledgment. Blank the message or click <span className="font-mono">×</span> to remove an override.
      </p>

      {/* Add picker */}
      {adding && (
        <div
          className="mb-3 p-3 bg-indigo-50 border border-indigo-200 rounded-lg flex items-center gap-2 flex-wrap"
          role="region"
          aria-label="Choose a student to add a personal message for"
        >
          <label
            htmlFor={`ps-picker-${classId}`}
            className="text-xs font-semibold text-indigo-900"
          >
            Add message for:
          </label>
          <select
            ref={pickerRef}
            id={`ps-picker-${classId}`}
            value={pickerValue}
            onChange={(e) => setPickerValue(e.target.value)}
            className="flex-1 min-w-[180px] px-3 py-1.5 min-h-[32px] text-sm border border-indigo-300 rounded-md bg-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
          >
            <option value="">— pick a student —</option>
            {availableStudents.map(s => (
              <option key={s.email} value={s.email}>
                {s.first_name} {(s.last_name || '').charAt(0)}. ({s.email})
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => addDraft(pickerValue)}
            disabled={!pickerValue}
            className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[32px] text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-md disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
          >
            <Plus size={12} aria-hidden="true" />
            Add
          </button>
          <button
            type="button"
            onClick={cancelPicker}
            className="inline-flex items-center gap-1 px-2 py-1.5 min-h-[32px] text-xs font-medium text-surface-600 hover:text-surface-900 hover:bg-surface-100 rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-surface-400"
          >
            Cancel
          </button>
        </div>
      )}

      {/* Empty states */}
      {cards.length === 0 && !adding && (
        studentsLoading ? (
          <div className="text-xs text-surface-500 italic flex items-center gap-2 py-3">
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
            Loading students…
          </div>
        ) : students.length === 0 ? (
          <div className="text-xs text-surface-500 italic py-3">
            No students are currently enrolled in this class.
          </div>
        ) : (
          <div
            id={`ps-no-students-${classId}`}
            className="text-xs text-surface-500 italic py-3"
          >
            No per-student messages yet. Click <strong>Add per-student message</strong> above to send
            a personal note to a specific student in this class.
          </div>
        )
      )}

      {availableStudents.length === 0 && students.length > 0 && cards.length > 0 && !adding && (
        <div className="text-[11px] text-surface-500 italic mb-3">
          Every enrolled student already has a per-student message in this class.
        </div>
      )}

      {/* Per-student cards */}
      {cards.length > 0 && (
        <div className="space-y-3" aria-live="polite">
          {cards.map(card => (
            <PerStudentCard
              key={card.userEmail}
              classId={classId}
              classLabel={classLabel}
              userEmail={card.userEmail}
              student={card.student}
              initialMessage={card.message}
              isDraft={card.isDraft}
              onSave={onSave}
              onRemoveDraft={() => removeDraft(card.userEmail)}
            />
          ))}
        </div>
      )}
    </section>
  )
}

/**
 * PerStudentCard — one editable per-student message. Mirrors the auto-save +
 * mid-edit conflict-guard pattern of ReminderEditor, scaled down to a
 * single-card layout. Each card auto-saves 800ms after the user stops typing
 * AND on blur AND on unmount (matching the existing pattern).
 *
 * Blank message on blur/unmount → setReminder() deletes the underlying row.
 * For drafts (no DB row yet), blanking does nothing; the parent removes the
 * draft card via the × button or implicit cancel.
 */
function PerStudentCard({
  classId, classLabel, userEmail, student,
  initialMessage, isDraft, onSave, onRemoveDraft,
}) {
  const [message, setMessage] = useState(initialMessage || '')
  const [saveState, setSaveState] = useState(null)
  const savedMessageRef = useRef(initialMessage || '')
  const messageRef = useRef(initialMessage || '')
  const debounceRef = useRef(null)
  const textareaRef = useRef(null)
  const messageId = useId()
  const helpId = useId()

  useAutoGrowTextarea(message, textareaRef, { min: 100, max: 280 })

  useEffect(() => { messageRef.current = message }, [message])

  // Re-sync from realtime (other instructor edited the same row)
  useEffect(() => {
    const incoming = initialMessage || ''
    if (debounceRef.current) return
    if (incoming === savedMessageRef.current) return
    savedMessageRef.current = incoming
    setMessage(incoming)
  }, [initialMessage])

  // Auto-focus a freshly-added draft card so the instructor starts typing
  useEffect(() => {
    if (isDraft) {
      setTimeout(() => textareaRef.current?.focus(), 50)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const persist = useCallback(async (val) => {
    setSaveState('saving')
    try {
      await onSave(classId, val, classLabel, userEmail)
      savedMessageRef.current = val.trim()
      setSaveState('saved')
      setTimeout(() => setSaveState(s => s === 'saved' ? null : s), 2000)
    } catch {
      setSaveState(null)
    }
  }, [onSave, classId, classLabel, userEmail])

  const handleChange = (val) => {
    setMessage(val)
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null
      if (val.trim() !== savedMessageRef.current.trim()) persist(val)
    }, 800)
  }

  const handleBlur = () => {
    // Flush pending save immediately on blur
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
      const val = messageRef.current
      if (val.trim() !== savedMessageRef.current.trim()) persist(val)
    }
  }

  const handleRemove = async () => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
    if (isDraft && !message.trim()) {
      // Draft with no content — just remove the card locally
      onRemoveDraft?.()
      return
    }
    // Real row OR draft with typed content — clear via setReminder (deletes row if exists)
    setMessage('')
    setSaveState('saving')
    try {
      await onSave(classId, '', classLabel, userEmail)
      savedMessageRef.current = ''
      setSaveState(null)
      if (isDraft) onRemoveDraft?.()
    } catch {
      setSaveState(null)
    }
  }

  // Flush on unmount
  useEffect(() => {
    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current)
        debounceRef.current = null
        const finalVal = messageRef.current
        if (finalVal.trim() !== savedMessageRef.current.trim()) {
          persist(finalVal).catch(() => {})
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const displayName = student
    ? `${student.first_name} ${(student.last_name || '').charAt(0)}.`
    : userEmail

  return (
    <div className="rounded-lg border border-surface-200 bg-white shadow-sm overflow-hidden">
      <header className="flex items-center justify-between gap-2 px-3 py-2 bg-indigo-50 border-b border-indigo-100">
        <div className="flex items-center gap-2 min-w-0">
          <UserCircle size={14} className="text-indigo-600 flex-shrink-0" aria-hidden="true" />
          <span className="text-xs font-semibold text-indigo-900 truncate">
            {displayName}
          </span>
          <span className="text-[10px] text-indigo-700 truncate hidden sm:inline">
            ({userEmail})
          </span>
          {isDraft && (
            <span className="text-[10px] font-medium text-amber-700 bg-amber-100 border border-amber-200 px-1.5 py-0.5 rounded">
              Draft — type to save
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={handleRemove}
          className="p-1 min-h-[28px] min-w-[28px] flex items-center justify-center text-surface-500 hover:text-red-600 hover:bg-red-50 rounded-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-red-400 transition-colors"
          aria-label={`Remove per-student message for ${displayName}`}
          title="Remove this per-student message"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </header>
      <div className="p-3 space-y-1">
        <label htmlFor={messageId} className="sr-only">
          Personal message for {displayName}
        </label>
        <textarea
          ref={textareaRef}
          id={messageId}
          value={message}
          onChange={(e) => handleChange(e.target.value)}
          onBlur={handleBlur}
          placeholder={`Type a personal message for ${displayName}…`}
          maxLength={1500}
          aria-describedby={helpId}
          className="w-full px-3 py-2 text-sm border border-surface-300 rounded-md resize-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-indigo-500 focus-visible:border-indigo-500"
          style={{ minHeight: 80 }}
        />
        <div className="flex justify-between items-center gap-3">
          <span id={helpId} className="text-[10px] text-surface-400">
            {message.length}/1500 — supports markdown · auto-saves
          </span>
          <SavedIndicator state={saveState} />
        </div>
      </div>
    </div>
  )
}


// ═══════════════════════════════════════════════════════════════════════════════
// WEEKLY LABS — REMINDER EDITOR
// ═══════════════════════════════════════════════════════════════════════════════

function WeeklyLabsSettings() {
  const { reminders, loading: remindersLoading } = useWeeklyReminders()
  const { items: classList, loading: classesLoading } = useClasses()
  const { setReminder } = useWeeklyReminderActions()

  const [activeKey, setActiveKey] = useState('global')
  const [historyOpen, setHistoryOpen] = useState(false)

  // Build scopes: global first, then active classes
  const scopes = useMemo(() => {
    const list = [{
      key: 'global',
      classId: null,
      label: 'All Classes',
      courseId: 'Global',
    }]
    const active = (classList || [])
      .filter(c => {
        const s = (c.status || '').toLowerCase()
        return s === 'active' || s === ''
      })
      .sort((a, b) => (a.course_id || '').localeCompare(b.course_id || ''))
    active.forEach(c => {
      const lbl = c.semester ? `${c.course_id} (${c.semester})` : (c.course_id || c.class_id)
      list.push({
        key: c.class_id,
        classId: c.class_id,
        label: lbl,
        courseId: c.course_id,
      })
    })
    return list
  }, [classList])

  // Map scope key → CLASS-LEVEL message string (drives the tab dot + the active
  // editor seed). Per-student override rows also live in `weekly_reminders` under
  // the same class_id but carry a user_email — they must NOT count here, or a
  // lingering per-student message would (a) keep the tab dot lit after the class
  // message is cleared and (b) bleed into the class editor on re-seed.
  const reminderByScope = useMemo(() => {
    const m = {}
    for (const r of reminders) {
      if (r.user_email) continue // skip per-student overrides — class-level only
      if (!r.message || !r.message.trim()) continue
      const key = r.class_id === null || r.class_id === undefined ? 'global' : r.class_id
      m[key] = r.message
    }
    return m
  }, [reminders])

  // Map class_id → count of per-student override messages (drives the secondary
  // tab indicator). Global scope ('All Classes') never has per-student rows.
  const perStudentCountByScope = useMemo(() => {
    const m = {}
    for (const r of reminders) {
      if (!r.user_email) continue        // class-level/global handled above
      if (!r.class_id) continue          // per-student rows are always class-scoped
      if (!r.message || !r.message.trim()) continue
      m[r.class_id] = (m[r.class_id] || 0) + 1
    }
    return m
  }, [reminders])

  const activeScope = scopes.find(s => s.key === activeKey) || scopes[0]
  const activeInitialMessage = reminderByScope[activeScope.key] || ''

  if (remindersLoading || classesLoading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading reminders…</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <SettingCard
        icon={MessageSquare}
        title="Mark All Done — Weekly Reminders"
        actions={
          <button
            type="button"
            onClick={() => setHistoryOpen(true)}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-600 hover:text-indigo-700 px-2.5 py-1.5 rounded-md hover:bg-indigo-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 min-h-[44px]"
          >
            <History size={13} aria-hidden="true" />
            View history
          </button>
        }
        footer={
          <>
            <Info size={13} className="settings-card-footer-icon" aria-hidden="true" />
            <span>
              Reminders are scoped per class — students see the global reminder plus any
              reminders set for the classes they're enrolled in. Each must be acknowledged
              separately in the Mark All Done popup. All changes are recorded in history.
            </span>
          </>
        }
      >
        <div className="settings-card-body--padded space-y-3">
          <ScopeTabStrip
            scopes={scopes}
            activeKey={activeKey}
            onChange={setActiveKey}
            reminderByScope={reminderByScope}
            perStudentCountByScope={perStudentCountByScope}
          />

          <div id={`scope-panel-${activeScope.key}`}>
            <ReminderEditor
              key={activeScope.key}
              scope={activeScope}
              initialMessage={activeInitialMessage}
              onSave={setReminder}
            />
          </div>

          {/* Per-student overrides — class scopes only, not on "All Classes" tab */}
          {activeScope.classId !== null && (
            <PerStudentReminders
              key={`ps-${activeScope.key}`}
              classId={activeScope.classId}
              classLabel={activeScope.label}
              reminders={reminders}
              onSave={setReminder}
            />
          )}
        </div>
      </SettingCard>

      <WeeklyReminderHistoryModal
        isOpen={historyOpen}
        onClose={() => setHistoryOpen(false)}
        classes={classList || []}
      />
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// EVALUATION (WOC RATIO) SETTINGS
// ═══════════════════════════════════════════════════════════════════════════════

function EvaluationSettings() {
  const { settings, loading } = useSettings()
  const actions = useSettingsActions()
  const [edits, setEdits] = useState({})

  const settingsMap = useMemo(() => {
    const m = {}
    settings.forEach(s => { m[s.setting_key] = s.setting_value })
    return m
  }, [settings])

  const saveFn = useCallback(async (key, value) => {
    const meta = EVAL_SETTINGS.find(e => e.key === key)
    if (!meta) return false
    const valueToSave = (value === '' || value === undefined) ? meta.default : String(value)
    return await actions.updateSetting(key, valueToSave, {
      silent: true,
      category: 'Evaluation',
      description: meta.desc,
    })
  }, [actions])

  const { queueSave, flushSave, saveState, pendingValuesRef } = useAutoSave(saveFn)

  // Sync edits from server, defaulting missing rows to documented defaults
  useEffect(() => {
    setEdits(prev => {
      const next = {}
      EVAL_SETTINGS.forEach(es => {
        if (pendingValuesRef.current[es.key] !== undefined) {
          next[es.key] = prev[es.key] ?? es.default
          return
        }
        const live = settingsMap[es.key]
        next[es.key] = (live !== undefined && live !== null && live !== '')
          ? String(live)
          : es.default
      })
      return next
    })
  }, [settingsMap, pendingValuesRef])

  const handleChange = (key, value) => {
    setEdits(prev => ({ ...prev, [key]: value }))
    queueSave(key, value)
  }

  const handleResetDefault = (key) => {
    const meta = EVAL_SETTINGS.find(e => e.key === key)
    if (!meta) return
    handleChange(key, meta.default)
  }

  if (loading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading evaluation settings…</p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {/* Intro context card */}
      <div className="settings-note">
        <Target size={16} className="settings-note-icon" aria-hidden="true" />
        <div className="settings-note-body">
          <p className="settings-note-title">WOC Ratio Scoring</p>
          <p className="settings-note-text">
            These seven knobs tune the student evaluation score. Changes auto-save and take effect immediately
            on the WOC Ratio page. Custom closed days and US holiday handling are managed separately
            on the WOC Ratio page itself.
          </p>
        </div>
      </div>

      {/* Settings list */}
      <SettingCard icon={Sliders} title="Scoring Parameters">
        {EVAL_SETTINGS.map(es => {
          const isUnset = settingsMap[es.key] === undefined || settingsMap[es.key] === null || settingsMap[es.key] === ''
          const inputId = `eval-${es.key}`
          const isAtDefault = String(edits[es.key]) === String(es.default)
          return (
            <SettingRow
              key={es.key}
              id={`setting-${es.key}`}
              label={es.label}
              labelFor={inputId}
              helper={es.desc}
              details={es.details}
              defaultHint={isUnset ? `Using default (${es.default}${es.suffix ? ' ' + es.suffix : ''}) — no override saved.` : null}
            >
              <DebouncedInput
                id={inputId}
                type="number"
                inputMode="decimal"
                min={es.min}
                step={es.step}
                value={edits[es.key] ?? ''}
                onChange={(v) => handleChange(es.key, v)}
                onBlur={() => flushSave(es.key)}
                className="settings-input--num"
                aria-describedby={`${inputId}-suffix`}
                suffix={es.suffix && <span id={`${inputId}-suffix`}>{es.suffix}</span>}
              />
              <button
                type="button"
                onClick={() => handleResetDefault(es.key)}
                disabled={isAtDefault}
                className="settings-icon-btn"
                title={`Reset to default (${es.default})`}
                aria-label={`Reset ${es.label} to default value of ${es.default}`}
              >
                <RotateCcw size={14} aria-hidden="true" />
              </button>
              <SavedIndicator state={saveState[es.key]} />
            </SettingRow>
          )
        })}
      </SettingCard>

      {/* Footer note about closed days */}
      <div className="settings-note">
        <Calendar size={15} className="settings-note-icon" aria-hidden="true" />
        <div className="settings-note-body">
          <p className="settings-note-text">
            Custom school closed days are managed on the <strong>WOC Ratio</strong> page under the{' '}
            <em>Closed Days</em> tab. They affect the school-day count used by every penalty and reward here.
          </p>
        </div>
      </div>
    </div>
  )
}
// ═══════════════════════════════════════════════════════════════════════════════
// AUDIT LOG SETTINGS — retention, purge, suspicious thresholds, read tracking
// ═══════════════════════════════════════════════════════════════════════════════

function AuditLogSettings() {
  const { profile, realProfile, isEmulating } = useAuth()
  const { settings, loading } = useSettings()
  const actions = useSettingsActions()
  const [edits, setEdits] = useState({})

  // Super admin check (matches usePermissions pattern: real super admin AND not emulating)
  const isSuperAdmin = isSuperAdminEmail(realProfile?.email) && !isEmulating

  const userName = profile
    ? `${profile.first_name || ''} ${(profile.last_name || '').charAt(0)}.`.trim()
    : 'Unknown'

  const settingsMap = useMemo(() => {
    const m = {}
    settings.forEach(s => { m[s.setting_key] = s.setting_value })
    return m
  }, [settings])

  // ── Numeric settings (retention + suspicious thresholds) ──
  const saveFn = useCallback(async (key, value) => {
    const meta = AUDIT_SETTINGS.find(e => e.key === key)
    if (!meta) return false
    const valueToSave = (value === '' || value === undefined) ? meta.default : String(value)
    return await actions.updateSetting(key, valueToSave, {
      silent: true,
      category: 'audit',
      description: meta.desc,
    })
  }, [actions])

  const { queueSave, flushSave, saveState, pendingValuesRef } = useAutoSave(saveFn)

  useEffect(() => {
    setEdits(prev => {
      const next = {}
      AUDIT_SETTINGS.forEach(es => {
        if (pendingValuesRef.current[es.key] !== undefined) {
          next[es.key] = prev[es.key] ?? es.default
          return
        }
        const live = settingsMap[es.key]
        next[es.key] = (live !== undefined && live !== null && live !== '')
          ? String(live)
          : es.default
      })
      return next
    })
  }, [settingsMap, pendingValuesRef])

  const handleChange = (key, value) => {
    setEdits(prev => ({ ...prev, [key]: value }))
    queueSave(key, value)
  }

  const handleResetDefault = (key) => {
    const meta = AUDIT_SETTINGS.find(e => e.key === key)
    if (!meta) return
    handleChange(key, meta.default)
  }

  // ── Tracked entities ──
  const [trackedRaw, setTrackedRaw] = useState('')
  const [trackedSaving, setTrackedSaving] = useState(false)
  const [trackedSavedFlash, setTrackedSavedFlash] = useState(false)
  const trackedLive = settingsMap.audit_track_view_entities ?? ''

  useEffect(() => { setTrackedRaw(String(trackedLive)) }, [trackedLive])

  const trackedDirty = useMemo(() => {
    const norm = (s) => String(s || '').split(',').map(x => x.trim()).filter(Boolean).join(',')
    return norm(trackedRaw) !== norm(trackedLive)
  }, [trackedRaw, trackedLive])

  const saveTrackedEntities = async () => {
    setTrackedSaving(true)
    try {
      const cleaned = trackedRaw.split(',').map(s => s.trim()).filter(Boolean).join(',')
      await actions.updateSetting('audit_track_view_entities', cleaned, {
        silent: true,
        category: 'audit',
        description: 'Comma-separated entity types whose page-views are tracked',
      })
      setTrackedSavedFlash(true)
      setTimeout(() => setTrackedSavedFlash(false), 2000)
    } finally {
      setTrackedSaving(false)
    }
  }

  // ── Failed-write counter ──
  const failedCount = Number(settingsMap.audit_failed_count) || 0
  const [resettingFailed, setResettingFailed] = useState(false)

  const resetFailedCount = async () => {
    setResettingFailed(true)
    try {
      await actions.updateSetting('audit_failed_count', '0', {
        silent: true,
        category: 'audit',
        description: 'Counter of failed audit_log INSERTs since last reset',
      })
      toast.success('Failed-write counter reset to 0')
      try {
        await supabase.from('audit_log').insert({
          user_email: profile?.email,
          user_name:  userName,
          action:      'Reset',
          entity_type: 'Audit Log',
          entity_id:   'FAILED_COUNT',
          details:     'Reset failed audit write counter to 0 from Settings',
        })
      } catch {}
    } catch (e) {
      toast.error(e.message || 'Could not reset')
    } finally {
      setResettingFailed(false)
    }
  }

  // ── Purge ──
  const [purgeOpen, setPurgeOpen] = useState(false)
  const [purgePreview, setPurgePreview] = useState(null)
  const [purgeLoading, setPurgeLoading] = useState(false)
  const [purgeExecuting, setPurgeExecuting] = useState(false)
  const purgeDialogRef = useDialogA11y(purgeOpen, () => {
    if (purgeExecuting) return
    setPurgeOpen(false); setPurgePreview(null)
  })

  const openPurge = async () => {
    const days = Number(edits.audit_retention_days) || 730
    if (days < 30) {
      toast.error('Retention must be at least 30 days to purge (safety minimum).')
      return
    }
    setPurgeOpen(true)
    setPurgeLoading(true)
    setPurgePreview(null)
    try {
      const { data, error: err } = await supabase.rpc('audit_log_purge_preview', { p_days_to_keep: days })
      if (err) throw err
      setPurgePreview(data)
    } catch (e) {
      toast.error(e.message || 'Preview failed')
      setPurgeOpen(false)
    } finally {
      setPurgeLoading(false)
    }
  }

  const executePurge = async () => {
    const days = Number(edits.audit_retention_days) || 730
    setPurgeExecuting(true)
    try {
      const { data, error: err } = await supabase.rpc('audit_log_purge', { p_days_to_keep: days })
      if (err) throw err
      toast.success(`Purged ${(data ?? 0).toLocaleString()} audit log entries`)
      setPurgeOpen(false); setPurgePreview(null)
    } catch (e) {
      toast.error(e.message || 'Purge failed')
    } finally {
      setPurgeExecuting(false)
    }
  }

  if (loading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading audit log settings…</p>
      </div>
    )
  }

  // ──────────────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">

      {/* Intro */}
      <div className="settings-note">
        <FileSearch size={16} className="settings-note-icon" aria-hidden="true" />
        <div className="settings-note-body">
          <p className="settings-note-title">Audit Log</p>
          <p className="settings-note-text">
            Control retention, monitoring sensitivity, and which entity views are tracked.
            Numeric settings auto-save. The Audit Log viewer is at{' '}
            <strong>Administration → Audit Log</strong>.
          </p>
        </div>
      </div>

      {/* ── Retention + Failed Writes + Purge ───────────────────────────── */}
      <SettingCard icon={History} title="Retention &amp; Purge">
        {[AUDIT_SETTINGS[0]].map(es => {
          const isUnset    = settingsMap[es.key] === undefined || settingsMap[es.key] === null || settingsMap[es.key] === ''
          const inputId    = `audit-${es.key}`
          const isAtDefault = String(edits[es.key]) === String(es.default)
          return (
            <SettingRow
              key={es.key}
              id={`setting-${es.key}`}
              label={es.label}
              labelFor={inputId}
              helper={es.desc}
              details={es.details}
              defaultHint={isUnset ? `Using default (${es.default} ${es.suffix}) — no override saved.` : null}
            >
              <DebouncedInput
                id={inputId}
                type="number"
                inputMode="decimal"
                min={es.min}
                step={es.step}
                value={edits[es.key] ?? ''}
                onChange={(v) => handleChange(es.key, v)}
                onBlur={() => flushSave(es.key)}
                className="settings-input--num"
                aria-describedby={`${inputId}-suffix`}
                suffix={<span id={`${inputId}-suffix`}>{es.suffix}</span>}
              />
              <button
                type="button"
                onClick={() => handleResetDefault(es.key)}
                disabled={isAtDefault}
                className="settings-icon-btn"
                title={`Reset to default (${es.default})`}
                aria-label={`Reset ${es.label} to default value of ${es.default}`}
              >
                <RotateCcw size={14} aria-hidden="true" />
              </button>
              <SavedIndicator state={saveState[es.key]} />
            </SettingRow>
          )
        })}

        <SettingRow
          id="setting-audit_failed_count"
          label="Failed Audit Writes"
          helper="Counter incremented by Phase 2's writeAudit() helper when an insert fails. A non-zero value indicates audit data may be incomplete."
        >
          <span
            className={
              'inline-flex items-center px-2.5 py-0.5 rounded-full text-sm font-medium border ' +
              (failedCount > 0
                ? 'bg-amber-100 text-amber-800 border-amber-300'
                : 'bg-green-100 text-green-800 border-green-300')
            }
            aria-live="polite"
          >
            {failedCount.toLocaleString()} failed
          </span>
          <button
            type="button"
            onClick={resetFailedCount}
            disabled={failedCount === 0 || resettingFailed}
            className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[32px] text-sm font-medium text-surface-700 bg-white border border-surface-300 rounded-lg hover:bg-surface-50 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500"
            aria-label="Reset failed-write counter to zero"
          >
            {resettingFailed && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
            Reset to 0
          </button>
        </SettingRow>

        <SettingRow
          id="setting-audit_purge_now"
          label="Purge Old Entries"
          helper={isSuperAdmin
            ? 'Permanently delete entries older than the retention period above. The purge action itself is recorded as a new audit log entry. Cannot be undone.'
            : 'Only Super Admin can purge audit log entries.'}
        >
          <button
            type="button"
            onClick={openPurge}
            disabled={!isSuperAdmin || purgeLoading || purgeExecuting}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[32px] text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
            aria-label="Preview audit log purge"
          >
            <Trash2 size={14} aria-hidden="true" />
            Purge Now
          </button>
        </SettingRow>
      </SettingCard>

      {/* ── Suspicious Activity Thresholds ────────────────────────────────── */}
      <SettingCard icon={AlertTriangle} title="Suspicious Activity Thresholds">
        {AUDIT_SETTINGS.slice(1).map(es => {
          const isUnset     = settingsMap[es.key] === undefined || settingsMap[es.key] === null || settingsMap[es.key] === ''
          const inputId     = `audit-${es.key}`
          const isAtDefault = String(edits[es.key]) === String(es.default)
          return (
            <SettingRow
              key={es.key}
              id={`setting-${es.key}`}
              label={es.label}
              labelFor={inputId}
              helper={es.desc}
              details={es.details}
              defaultHint={isUnset ? `Using default (${es.default} ${es.suffix}) — no override saved.` : null}
            >
              <DebouncedInput
                id={inputId}
                type="number"
                inputMode="decimal"
                min={es.min}
                step={es.step}
                value={edits[es.key] ?? ''}
                onChange={(v) => handleChange(es.key, v)}
                onBlur={() => flushSave(es.key)}
                className="settings-input--num"
                aria-describedby={`${inputId}-suffix`}
                suffix={<span id={`${inputId}-suffix`}>{es.suffix}</span>}
              />
              <button
                type="button"
                onClick={() => handleResetDefault(es.key)}
                disabled={isAtDefault}
                className="settings-icon-btn"
                title={`Reset to default (${es.default})`}
                aria-label={`Reset ${es.label} to default value of ${es.default}`}
              >
                <RotateCcw size={14} aria-hidden="true" />
              </button>
              <SavedIndicator state={saveState[es.key]} />
            </SettingRow>
          )
        })}
      </SettingCard>

      {/* ── Read Tracking ────────────────────────────────────────────────── */}
      <SettingCard icon={Eye} title="Read Tracking — Entity Allowlist">
        <SettingRow
          id="setting-audit_track_view_entities"
          label="Tracked Entity Types"
          labelFor="audit-track-input"
          helper='Comma-separated entity types whose page-views are written to audit_log as action="View". Leave empty to disable read tracking.'
          details={{
            what: 'When a page calls trackView(entityType, entityId), the call only writes an audit row if entityType appears in this list.',
            where: 'Wired into the Audit Log page itself; UsersPage and AccessPage can opt-in via a one-line useEffect (see Phase 1 follow-up notes).',
            effect: 'Lets you meta-audit access to sensitive pages without instrumenting every page. Keep the list short — every tracked view creates a row.',
          }}
        >
          <input
            id="audit-track-input"
            type="text"
            value={trackedRaw}
            onChange={e => setTrackedRaw(e.target.value)}
            className="settings-input"
            placeholder="Users, Audit Log, Access Page, Settings"
            aria-label="Tracked entity types, comma-separated"
          />
          <button
            type="button"
            onClick={saveTrackedEntities}
            disabled={trackedSaving || !trackedDirty}
            className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[32px] text-sm font-medium text-white bg-brand-600 rounded-lg hover:bg-brand-700 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500"
          >
            {trackedSaving
              ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              : <Save size={14} aria-hidden="true" />}
            Save
          </button>
          {trackedSavedFlash && (
            <span className="text-xs text-green-700 flex items-center gap-1" aria-live="polite">
              <CheckCircle2 size={12} aria-hidden="true" /> Saved
            </span>
          )}
        </SettingRow>
      </SettingCard>

      {/* Purge confirmation modal */}
      {purgeOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          style={{ background: 'rgba(0,0,0,0.5)' }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="audit-purge-title"
          onClick={e => {
            if (e.target === e.currentTarget && !purgeExecuting) {
              setPurgeOpen(false); setPurgePreview(null)
            }
          }}
        >
          <div
            ref={purgeDialogRef}
            className="bg-white rounded-xl shadow-xl w-full max-w-md overflow-hidden flex flex-col"
          >
            <div className="flex items-center justify-between p-4 border-b border-surface-200">
              <h2 id="audit-purge-title" className="text-base font-semibold text-surface-900 flex items-center gap-2">
                <AlertTriangle size={18} className="text-red-600" aria-hidden="true" />
                Confirm Audit Log Purge
              </h2>
              <button
                type="button"
                onClick={() => { setPurgeOpen(false); setPurgePreview(null) }}
                disabled={purgeExecuting}
                className="p-1 min-h-[32px] min-w-[32px] flex items-center justify-center text-surface-500 hover:text-surface-900 rounded-md hover:bg-surface-100 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500"
                aria-label="Close"
              >
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div className="p-4 space-y-3 text-sm">
              {purgeLoading ? (
                <div className="text-center py-4">
                  <Loader2 size={20} className="mx-auto mb-2 animate-spin text-brand-500" aria-hidden="true" />
                  Counting entries to purge…
                </div>
              ) : (
                <>
                  <p className="text-surface-800">
                    This will permanently delete{' '}
                    <strong className="text-red-600">{(purgePreview ?? 0).toLocaleString()}</strong>{' '}
                    audit log {purgePreview === 1 ? 'entry' : 'entries'} older than{' '}
                    <strong>{edits.audit_retention_days || 730} days</strong>.
                  </p>
                  <p className="text-xs text-surface-600">
                    The purge itself will be recorded as a new audit log entry. This action cannot be undone.
                  </p>
                  {purgePreview === 0 && (
                    <div className="p-2 bg-green-50 border border-green-200 rounded-md text-xs text-green-800">
                      Nothing to purge — no entries are older than the retention period.
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="px-4 py-3 border-t border-surface-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => { setPurgeOpen(false); setPurgePreview(null) }}
                disabled={purgeExecuting}
                className="px-3 py-1.5 min-h-[32px] text-sm font-medium text-surface-700 bg-white border border-surface-300 rounded-lg hover:bg-surface-50 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-500"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={executePurge}
                disabled={purgeLoading || purgeExecuting || !purgePreview}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[32px] text-sm font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600"
              >
                {purgeExecuting && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                {purgeExecuting
                  ? 'Purging…'
                  : `Purge ${(purgePreview ?? 0).toLocaleString()} ${purgePreview === 1 ? 'Entry' : 'Entries'}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// GENERIC CRUD TABLE SECTION
// Used by: Categories, Asset Locations, Inventory Locations, Vendors, WO Statuses
// Functionally preserved from previous version; wrapped in SettingCard for visual consistency.
// ═══════════════════════════════════════════════════════════════════════════════

function CrudSection({ title, icon: Icon, useItemsHook, useActionsHook, idColumn, columns, defaultItem, searchable }) {
  const { items, loading, refresh } = useItemsHook()
  const actions = useActionsHook()
  const [editing, setEditing] = useState(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const fieldIdBase = useId()
  const [form, setForm] = useState({})
  const [search, setSearch] = useState('')

  const filtered = useMemo(() => {
    if (!search || !searchable) return items
    const s = search.toLowerCase()
    return items.filter(item =>
      columns.some(col => String(item[col.key] || '').toLowerCase().includes(s))
    )
  }, [items, search, searchable, columns])

  const startAdd = () => { setForm({ ...defaultItem }); setEditing('new') }
  const startEdit = (item) => { setForm({ ...item }); setEditing(item) }
  const cancel = () => { setEditing(null); setForm({}) }

  const handleSave = async () => {
    try {
      const validated = { ...form }
      columns.forEach(col => {
        if (col.type === 'color' && !validated[col.key]) validated[col.key] = '#228be6'
      })

      if (editing === 'new') {
        await actions.addItem(validated)
      } else {
        const updates = { ...validated }
        delete updates[idColumn]
        await actions.updateItem(validated[idColumn], updates)
      }
      cancel()
      refresh()
    } catch {}
  }

  const handleDelete = (id) => setConfirmDeleteId(id)
  const deleteConfirmed = async () => {
    const id = confirmDeleteId
    setConfirmDeleteId(null)
    if (id == null) return
    try {
      await actions.deleteItem(id)
      refresh()
    } catch {}
  }

  if (loading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading…</p>
      </div>
    )
  }

  // Header right-side actions: search + Add
  const headerActions = (
    <>
      {searchable && items.length > 8 && (
        <div className="relative">
          <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-surface-400" aria-hidden="true" />
          <input
            type="text"
            value={search}
            onChange={e => setSearch(e.target.value)}
            placeholder="Search…"
            className="input text-xs pl-7 w-32"
            aria-label={`Search ${title}`}
          />
        </div>
      )}
      <button
        type="button"
        onClick={startAdd}
        className="text-xs text-brand-600 font-medium hover:underline flex items-center gap-1 px-2 py-1 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
      >
        <Plus size={12} aria-hidden="true" /> Add
      </button>
    </>
  )

  return (
    <SettingCard icon={Icon} title={title} count={items.length} actions={headerActions}>
      <ConfirmDialog
        open={confirmDeleteId != null}
        title="Delete this item?"
        message="This cannot be undone."
        confirmLabel="Delete"
        cancelLabel="Cancel"
        onConfirm={deleteConfirmed}
        onClose={() => setConfirmDeleteId(null)}
      />
      {/* Add/Edit Form */}
      {editing && (
        <div className="px-4 py-3 bg-brand-50 border-b border-brand-100 space-y-2">
          <div className="text-xs font-semibold text-brand-700 mb-1">
            {editing === 'new' ? 'Add New' : 'Edit'}
          </div>
          <div className="flex flex-wrap gap-2">
            {columns.filter(col => col.key !== idColumn || editing === 'new').map(col => (
              <div key={col.key} className={`${col.wide ? 'flex-[2]' : 'flex-1'} min-w-[120px]`}>
                <label htmlFor={`${fieldIdBase}-${col.key}`} className="text-[10px] text-surface-500 font-medium block mb-0.5">{col.label}</label>
                {col.type === 'select' ? (
                  <select
                    id={`${fieldIdBase}-${col.key}`}
                    value={form[col.key] || ''}
                    onChange={e => setForm(f => ({ ...f, [col.key]: e.target.value }))}
                    className="input text-sm"
                  >
                    {col.options.map(o => <option key={o} value={o}>{o}</option>)}
                  </select>
                ) : col.type === 'color' ? (
                  <div className="flex gap-1 items-center">
                    <input
                      type="color"
                      value={form[col.key] || '#228be6'}
                      onChange={e => setForm(f => ({ ...f, [col.key]: e.target.value }))}
                      className="w-8 h-8 rounded cursor-pointer border-0"
                      aria-label={`${col.label} color picker`}
                    />
                    <input
                      type="text"
                      value={form[col.key] || ''}
                      onChange={e => setForm(f => ({ ...f, [col.key]: e.target.value }))}
                      className="input text-sm flex-1"
                      placeholder="#228be6"
                      aria-label={`${col.label} hex value`}
                    />
                  </div>
                ) : (
                  <input
                    id={`${fieldIdBase}-${col.key}`}
                    type={col.type || 'text'}
                    value={form[col.key] || ''}
                    onChange={e => setForm(f => ({ ...f, [col.key]: e.target.value }))}
                    className="input text-sm"
                    placeholder={col.placeholder || ''}
                    readOnly={col.key === idColumn}
                  />
                )}
              </div>
            ))}
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleSave}
              disabled={actions.saving}
              className="px-3 py-1.5 rounded-lg bg-brand-600 text-white text-xs font-medium flex items-center gap-1 hover:bg-brand-700 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
            >
              {actions.saving ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />} Save
            </button>
            <button
              type="button"
              onClick={cancel}
              className="px-3 py-1.5 rounded-lg bg-surface-100 text-surface-600 text-xs hover:bg-surface-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Table */}
      {filtered.length === 0 ? (
        <div className="text-center py-8 text-surface-400 text-sm">
          {search ? 'No matches found' : 'No items yet'}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-surface-50 text-left">
                {columns.map(col => (
                  <th scope="col" key={col.key} className="px-4 py-2 text-xs font-semibold text-surface-600">{col.label}</th>
                ))}
                <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600 w-20">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-100">
              {filtered.map((item, idx) => (
                <tr key={item[idColumn] || idx} className="hover:bg-surface-50">
                  {columns.map(col => (
                    <td key={col.key} className="px-4 py-2 text-surface-700">
                      {col.type === 'color' ? (
                        <span className="inline-flex items-center gap-1.5">
                          <span className="w-4 h-4 rounded" style={{ backgroundColor: item[col.key] || '#ccc' }} aria-hidden="true" />
                          {String(item[col.key] ?? '')}
                        </span>
                      ) : col.key === 'status' ? (
                        <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${
                          item[col.key] === 'Active' ? 'bg-emerald-100 text-emerald-800' : 'bg-surface-100 text-surface-500'
                        }`}>{item[col.key] || '—'}</span>
                      ) : col.key === 'is_closed' || col.key === 'is_closed_status' ? (
                        <span className={`text-xs font-medium ${item[col.key] === 'Yes' ? 'text-red-600' : 'text-surface-400'}`}>
                          {item[col.key] || 'No'}
                        </span>
                      ) : (
                        String(item[col.key] ?? '—')
                      )}
                    </td>
                  ))}
                  <td className="px-4 py-2">
                    <div className="flex gap-1">
                      <button
                        type="button"
                        onClick={() => startEdit(item)}
                        className="p-1 rounded hover:bg-surface-100 text-surface-400 hover:text-brand-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
                        aria-label={`Edit ${item[idColumn] || 'item'}`}
                        title="Edit"
                      >
                        <Edit3 size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(item[idColumn])}
                        className="p-1 rounded hover:bg-red-50 text-surface-400 hover:text-red-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
                        aria-label={`Delete ${item[idColumn] || 'item'}`}
                        title="Delete"
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </SettingCard>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// LOOKUP-TABLE SECTION WRAPPERS
// ═══════════════════════════════════════════════════════════════════════════════

function CategoriesSection() {
  return <CrudSection
    title="Categories"
    icon={Tag}
    useItemsHook={useCategories}
    useActionsHook={useCategoryActions}
    idColumn="category_id"
    columns={[
      { key: 'category_id', label: 'ID' },
      { key: 'category_name', label: 'Name', wide: true },
      { key: 'description', label: 'Description', wide: true },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'] }
    ]}
    defaultItem={{ category_name: '', description: '', status: 'Active' }}
  />
}

function AssetLocationsSection() {
  return <CrudSection
    title="Asset Locations"
    icon={MapPin}
    useItemsHook={useAssetLocations}
    useActionsHook={useAssetLocationActions}
    idColumn="location_id"
    columns={[
      { key: 'location_id', label: 'ID' },
      { key: 'location_name', label: 'Name', wide: true },
      { key: 'description', label: 'Description', wide: true },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'] }
    ]}
    defaultItem={{ location_name: '', description: '', status: 'Active' }}
  />
}

function InventoryLocationsSection() {
  return <CrudSection
    title="Inventory Locations"
    icon={Box}
    useItemsHook={useInventoryLocations}
    useActionsHook={useInventoryLocationActions}
    idColumn="location_id"
    searchable
    columns={[
      { key: 'location_id', label: 'ID' },
      { key: 'location_name', label: 'Name', wide: true },
      { key: 'description', label: 'Description', wide: true },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'] }
    ]}
    defaultItem={{ location_name: '', description: '', status: 'Active' }}
  />
}

function VendorsSection() {
  return <CrudSection
    title="Vendors"
    icon={Truck}
    useItemsHook={useVendorsList}
    useActionsHook={useVendorActions}
    idColumn="vendor_id"
    searchable
    columns={[
      { key: 'vendor_id', label: 'ID' },
      { key: 'vendor_name', label: 'Name', wide: true },
      { key: 'contact_name', label: 'Contact' },
      { key: 'phone', label: 'Phone' },
      { key: 'email', label: 'Email' },
      { key: 'website', label: 'Website' },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'] }
    ]}
    defaultItem={{ vendor_name: '', contact_name: '', phone: '', email: '', website: '', status: 'Active' }}
  />
}

function WOStatusesSection() {
  return <CrudSection
    title="Work Order Statuses"
    icon={ClipboardList}
    useItemsHook={useWOStatuses}
    useActionsHook={useWOStatusActions}
    idColumn="status_id"
    columns={[
      { key: 'status_id', label: 'ID' },
      { key: 'status_name', label: 'Name' },
      { key: 'description', label: 'Description', wide: true },
      { key: 'color', label: 'Color', type: 'color' },
      { key: 'display_order', label: 'Order', type: 'number' },
      { key: 'is_closed_status', label: 'Is Closed', type: 'select', options: ['Yes', 'No'] },
      { key: 'status', label: 'Status', type: 'select', options: ['Active', 'Inactive'] }
    ]}
    defaultItem={{ status_name: '', description: '', color: '#228be6', display_order: 0, is_closed_status: 'No', status: 'Active' }}
  />
}

// ═══════════════════════════════════════════════════════════════════════════════
// WEEK CALCULATION HELPERS (for Classes section)
// ═══════════════════════════════════════════════════════════════════════════════

function calculateWeeks(startDate, endDate, sbStart, sbEnd, finalsStart, finalsEnd, weekEndOffset = 3) {
  if (!startDate || !endDate) return []

  const start = new Date(startDate + 'T12:00:00')
  const end = new Date(endDate + 'T12:00:00')
  if (isNaN(start) || isNaN(end) || end <= start) return []

  const sbS = sbStart ? new Date(sbStart + 'T12:00:00') : null
  const sbE = sbEnd ? new Date(sbEnd + 'T12:00:00') : null
  const fS = finalsStart ? new Date(finalsStart + 'T12:00:00') : null
  const fE = finalsEnd ? new Date(finalsEnd + 'T12:00:00') : null

  // Find first Monday on or before start
  const weekStart = new Date(start)
  while (weekStart.getDay() !== 1) weekStart.setDate(weekStart.getDate() - 1)

  const weeks = []
  let current = new Date(weekStart)
  let weekNum = 1

  while (current <= end) {
    const wkMon = new Date(current)
    // Week ends on the last lab-open day (Thu=+3 default, Fri=+4) —
    // driven by the lab_visible_days setting via useLabVisibleDays().
    const wkEnd = new Date(current)
    wkEnd.setDate(wkEnd.getDate() + weekEndOffset)

    let type = 'normal'
    if (sbS && sbE && wkMon >= sbS && wkMon <= sbE) {
      type = 'spring_break'
    } else if (fS && fE && wkMon >= fS && wkMon <= fE) {
      type = 'finals'
    }

    const fmtShort = (d) => `${d.getMonth() + 1}/${d.getDate()}`

    weeks.push({
      num: type === 'spring_break' ? 'SB' : type === 'finals' ? 'Finals' : `W${weekNum}`,
      start: fmtShort(wkMon),
      end: fmtShort(wkEnd),
      type,
    })

    if (type !== 'spring_break') weekNum++
    current.setDate(current.getDate() + 7)
  }

  return weeks
}

function countClassWeeks(cls, weekEndOffset = 3) {
  if (!cls.start_date || !cls.end_date) return null
  const weeks = calculateWeeks(
    String(cls.start_date).substring(0, 10),
    String(cls.end_date).substring(0, 10),
    cls.spring_break_start ? String(cls.spring_break_start).substring(0, 10) : '',
    cls.spring_break_end ? String(cls.spring_break_end).substring(0, 10) : '',
    cls.finals_start ? String(cls.finals_start).substring(0, 10) : '',
    cls.finals_end ? String(cls.finals_end).substring(0, 10) : '',
    weekEndOffset
  )
  return weeks.filter(w => w.type === 'normal').length
}
// ═══════════════════════════════════════════════════════════════════════════════
// CLASSES SECTION (custom — has dates, enrollment, required hours, week preview)
// Internal logic preserved from previous version; outer shell updated to SettingCard.
// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
// ACADEMIC TERMS — one calendar per semester, entered once
// ═══════════════════════════════════════════════════════════════════════════════

const TERM_DATE_FIELDS = [
  ['begin_date', 'Begin *'], ['end_date', 'End *'],
  ['first_half_end', 'First 8 weeks end'], ['second_half_start', 'Second 8 weeks start'],
  ['spring_break_start', 'Spring break start'], ['spring_break_end', 'Spring break end'],
  ['finals_start', 'Finals start'], ['finals_end', 'Finals end'],
]
// Drop / withdraw deadlines depend on when a CLASS starts, so they live on the class, not here.
const EMPTY_TERM = { name: '', begin_date: '', end_date: '', first_half_end: '', second_half_start: '', spring_break_start: '', spring_break_end: '', finals_start: '', finals_end: '', status: 'Active', notes: '' }

function TermsSection() {
  const { hasPerm } = usePermissions('Settings')
  const canManage = hasPerm('manage_terms')
  const { terms, current, loading } = useAcademicTerms()
  const { saving, saveTerm, archiveTerm, previewPropagation, propagateTerm } = useTermActions()
  const { items: classes } = useClasses()
  const { weekEndOffset } = useLabVisibleDays()
  const [editing, setEditing] = useState(null)      // null | 'new' | term_id
  const [form, setForm] = useState(EMPTY_TERM)
  const [showArchived, setShowArchived] = useState(false)
  const [propagate, setPropagate] = useState(null)  // { term, prev, classesToUpdate, overriding, syllabiToUpdate }

  const shown = showArchived ? terms : terms.filter(t => t.status !== 'Archived')
  const classCount = (t) => classes.filter(c => c.term_id === t.term_id).length
  const nudge = needsNextTerm(terms)

  const startNew = (seed = null) => { setForm(seed ? { ...EMPTY_TERM, ...seed } : { ...EMPTY_TERM }); setEditing('new') }
  const startEdit = (t) => { setForm({ ...EMPTY_TERM, ...t, notes: t.notes || '' }); setEditing(t.term_id) }
  const cancel = () => { setEditing(null); setForm(EMPTY_TERM) }

  const weekPreview = useMemo(() => {
    if (!form.begin_date || !form.end_date) return []
    return calculateWeeks(form.begin_date, form.end_date, form.spring_break_start, form.spring_break_end, form.finals_start, form.finals_end, weekEndOffset)
  }, [form.begin_date, form.end_date, form.spring_break_start, form.spring_break_end, form.finals_start, form.finals_end, weekEndOffset])
  const normalWeekCount = weekPreview.filter(w => w.type === 'normal').length

  const handleSave = async () => {
    const prev = editing && editing !== 'new' ? terms.find(t => t.term_id === editing) || null : null
    const saved = await saveTerm(form, prev)
    if (!saved) return
    setEditing(null); setForm(EMPTY_TERM)
    // Dates changed on an existing term → offer to push them out.
    if (prev) {
      const datesChanged = ['begin_date', 'end_date', 'first_half_end', 'second_half_start', 'spring_break_start', 'spring_break_end', 'finals_start', 'finals_end']
        .some(k => String(prev[k] || '').substring(0, 10) !== String(saved[k] || '').substring(0, 10))
      if (datesChanged) {
        const p = await previewPropagation(saved, prev)
        if (p.classesToUpdate.length || p.syllabiToUpdate.length) setPropagate({ term: saved, prev, ...p })
      }
    }
  }

  const suggestion = terms.length ? suggestNextTerm(terms) : null

  return (
    <>
      <ConfirmDialog
        open={!!propagate}
        variant="primary"
        title={`Apply the new ${propagate?.term?.name} dates?`}
        message={propagate && (
          <div className="space-y-2 text-sm">
            <p>
              <strong>{propagate.classesToUpdate.length}</strong> class{propagate.classesToUpdate.length === 1 ? '' : 'es'} follow this term's calendar and would be updated
              {propagate.syllabiToUpdate.length ? <>, and <strong>{propagate.syllabiToUpdate.length}</strong> syllab{propagate.syllabiToUpdate.length === 1 ? 'us' : 'i'} still matching the old dates</> : null}.
            </p>
            {propagate.classesToUpdate.length > 0 && (
              <p className="text-xs text-surface-600">Classes: {propagate.classesToUpdate.map(c => c.course_id).join(', ')}</p>
            )}
            {propagate.syllabiToUpdate.length > 0 && (
              <p className="text-xs text-surface-600">Syllabi: {propagate.syllabiToUpdate.map(x => x.course_id).join(', ')}</p>
            )}
            {propagate.overriding.length > 0 && (
              <p className="text-xs text-amber-700">Left alone (own calendar): {propagate.overriding.map(c => c.course_id).join(', ')}</p>
            )}
            <p className="text-xs text-surface-500">Choose "Not now" to leave everything as it is — the term is already saved.</p>
          </div>
        )}
        confirmLabel="Apply dates"
        cancelLabel="Not now"
        busy={saving}
        onConfirm={async () => { await propagateTerm(propagate.term, { classes: propagate.classesToUpdate, syllabi: propagate.syllabiToUpdate }); setPropagate(null) }}
        onClose={() => setPropagate(null)}
      />

      <SettingCard
        icon={Calendar}
        title="Academic Terms"
        count={shown.length}
        actions={canManage && (
          <div className="flex items-center gap-2 flex-wrap">
            <button type="button" onClick={() => setShowArchived(v => !v)} className="btn-secondary btn-sm min-h-[44px]" aria-pressed={showArchived}>
              {showArchived ? 'Hide archived' : 'Show archived'}
            </button>
            {suggestion && (
              <button type="button" onClick={() => startNew(suggestion)} className="btn-secondary btn-sm min-h-[44px]" title={`Pre-filled from ${suggestion._template}`}>
                <Plus size={14} aria-hidden="true" /> Add {suggestion.name}
              </button>
            )}
            <button type="button" onClick={() => startNew()} className="btn-primary btn-sm min-h-[44px]">
              <Plus size={14} aria-hidden="true" /> Add term
            </button>
          </div>
        )}
      >
        <div className="px-4 py-2 text-[11px] text-surface-500 border-b border-surface-100">
          Semester dates live here once. Classes take their start/end from the term (full term, first or second 8 weeks) and inherit spring break and finals; syllabi and every semester dropdown read from here too. Last day to drop / withdraw are set per class (they depend on the class start).
          {current && <> Current term: <strong>{current.name}</strong>.</>}
        </div>

        {nudge && (
          <div className="mx-4 my-3 flex items-start gap-2 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2" role="status">
            <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              {current?.name} is more than half over and no term follows it.
              {canManage && suggestion ? <> Add <button type="button" onClick={() => startNew(suggestion)} className="underline font-semibold min-h-[24px]">{suggestion.name}</button> so classes and the schedule can be built for it.</> : ' Ask an instructor to add the next term.'}
            </span>
          </div>
        )}

        {editing && canManage && (
          <div className="px-4 py-4 bg-brand-50 border-b border-brand-100 space-y-3">
            <div className="text-xs font-semibold text-brand-700">{editing === 'new' ? 'Add term' : `Edit ${form.name}`}</div>
            {form._template && <p className="text-[11px] text-surface-500">Dates pre-filled from {form._template}, shifted a year and snapped to Monday/Friday — check them against the college calendar.</p>}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <label htmlFor="st-term-name" className="text-[10px] text-surface-500 font-medium">Name *</label>
                <input id="st-term-name" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} disabled={editing !== 'new'} placeholder="Spring 2027" className="input text-sm" aria-describedby="st-term-name-help" />
                <p id="st-term-name-help" className="text-[10px] text-surface-500 mt-0.5">"Spring YYYY" or "Fall YYYY" — must match how classes name the semester.</p>
              </div>
              <div>
                <label htmlFor="st-term-status" className="text-[10px] text-surface-500 font-medium">Status</label>
                <select id="st-term-status" value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} className="input text-sm">
                  <option>Active</option><option>Archived</option>
                </select>
              </div>
              <div className="col-span-2">
                <label htmlFor="st-term-notes" className="text-[10px] text-surface-500 font-medium">Notes</label>
                <input id="st-term-notes" value={form.notes || ''} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))} className="input text-sm" placeholder="e.g. confirmed against the 2026-27 college calendar" />
              </div>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {TERM_DATE_FIELDS.map(([k, label]) => (
                <div key={k}>
                  <label htmlFor={`st-term-${k}`} className="text-[10px] text-surface-500 font-medium">{label}</label>
                  <input id={`st-term-${k}`} type="date" value={form[k] || ''} onChange={e => setForm(f => ({ ...f, [k]: e.target.value }))} className="input text-sm" />
                </div>
              ))}
            </div>
            <p className="text-[10px] text-surface-500">First / second 8 weeks: an 8-week class set to "First 8 weeks" runs Begin → First 8 weeks end; "Second 8 weeks" runs Second 8 weeks start → End. Leave blank to use week 8 / week 9.</p>
            {weekPreview.length > 0 && (
              <div className="bg-white border border-surface-200 rounded-lg p-3">
                <div className="text-xs font-semibold text-surface-700 flex items-center gap-1.5 mb-2"><Calendar size={13} className="text-brand-500" aria-hidden="true" /> Week Preview ({normalWeekCount} weeks)</div>
                <div className="flex flex-wrap gap-1.5">
                  {weekPreview.map((w, i) => (
                    <div key={i} className={`text-center px-2 py-1.5 rounded-lg text-[10px] font-medium border min-w-[60px] ${w.type === 'spring_break' ? 'bg-blue-50 border-blue-200 text-blue-700' : w.type === 'finals' ? 'bg-red-50 border-red-200 text-red-700' : 'bg-emerald-50 border-emerald-200 text-emerald-700'}`}>
                      <div className="font-bold">{w.num}</div><div className="opacity-75">{w.start}–{w.end}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={handleSave} disabled={saving} className="btn-primary btn-sm min-h-[44px]">{saving ? 'Saving…' : 'Save term'}</button>
              <button type="button" onClick={cancel} disabled={saving} className="btn-secondary btn-sm min-h-[44px]">Cancel</button>
            </div>
          </div>
        )}

        {loading ? (
          <div className="p-8 text-center text-surface-400 text-sm">Loading…</div>
        ) : shown.length === 0 ? (
          <div className="p-8 text-center text-surface-400 text-sm">No terms yet. Add Fall and Spring terms here and classes will pick their dates from them.</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">Academic terms</caption>
              <thead>
                <tr className="bg-surface-50 text-left">
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Term</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Dates</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">8-week split</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Spring break</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Finals</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600 text-center">Classes</th>
                  {canManage && <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600 text-right">Actions</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-100">
                {shown.map(t => (
                  <tr key={t.term_id} className={`hover:bg-surface-50 ${t.status === 'Archived' ? 'opacity-50' : ''}`}>
                    <td className="px-4 py-2 font-medium">
                      {t.name}
                      {current?.term_id === t.term_id && <span className="ml-2 inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">Current</span>}
                      {t.status === 'Archived' && <span className="ml-2 inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium bg-surface-100 text-surface-500 border border-surface-200">Archived</span>}
                      {t.notes && <div className="text-[11px] text-surface-400 mt-0.5 max-w-[260px] truncate" title={t.notes}>{t.notes}</div>}
                    </td>
                    <td className="px-4 py-2 text-xs text-surface-600 whitespace-nowrap">{fmtTermShort(t.begin_date)} – {fmtTermShort(t.end_date)}</td>
                    <td className="px-4 py-2 text-xs text-surface-600 whitespace-nowrap">{t.first_half_end ? `${fmtTermShort(t.first_half_end)} | ${fmtTermShort(t.second_half_start)}` : <span className="text-surface-400">wk 8 / 9</span>}</td>
                    <td className="px-4 py-2 text-xs text-surface-600 whitespace-nowrap">{t.spring_break_start ? `${fmtTermShort(t.spring_break_start)} – ${fmtTermShort(t.spring_break_end)}` : '—'}</td>
                    <td className="px-4 py-2 text-xs text-surface-600 whitespace-nowrap">{t.finals_start ? `${fmtTermShort(t.finals_start)} – ${fmtTermShort(t.finals_end)}` : '—'}</td>
                    <td className="px-4 py-2 text-xs text-center">{classCount(t)}</td>
                    {canManage && (
                      <td className="px-4 py-2 text-right whitespace-nowrap">
                        <button type="button" onClick={() => startEdit(t)} className="p-2 rounded-lg hover:bg-surface-100 text-surface-500 min-h-[44px] min-w-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" aria-label={`Edit ${t.name}`} title="Edit"><Edit3 size={14} aria-hidden="true" /></button>
                        <button type="button" onClick={() => archiveTerm(t, t.status !== 'Archived')} className="p-2 rounded-lg hover:bg-surface-100 text-surface-500 min-h-[44px] min-w-[44px] focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500" aria-label={t.status === 'Archived' ? `Restore ${t.name}` : `Archive ${t.name}`} title={t.status === 'Archived' ? 'Restore' : 'Archive'}>
                          {t.status === 'Archived' ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SettingCard>
    </>
  )
}

function ClassesSection() {
  const { items: classes, loading, refresh } = useClasses()
  const actions = useClassActions()
  // Academic terms — the semester dropdown and, unless a class overrides
  // them, its start/end (by "runs") and spring break / finals.
  const { terms, current: currentTerm } = useAcademicTerms()
  const termById = useMemo(() => new Map(terms.map(t => [t.term_id, t])), [terms])
  const legacySemesters = useMemo(() => semesterOptions([], classes.map(c => c.semester)).filter(n => !terms.some(t => t.name === n)), [classes, terms])
  /** Fill the date fields a class inherits from its term (no-op when overriding or no term). */
  const applyTermDates = (f) => {
    const t = termById.get(f.term_id)
    if (!t || f.override_term_dates) return f
    return { ...f, semester: t.name, ...datesForRuns(t, f.runs || 'full'), ...calendarFromTerm(t, { runs: f.runs || 'full' }) }
  }
  // Instructor profiles for the Instructor dropdown. A class links to one by
  // email; "Other" keeps a typed name for an outside instructor (e.g. an
  // adjunct who isn't a CMMS user) with no link.
  const [instructors, setInstructors] = useState([])
  useEffect(() => {
    let cancelled = false
    supabase.from('profiles').select('email, first_name, last_name, status').eq('role', 'Instructor').order('last_name')
      // Leave out the super-admin service account unless a class is already linked to it.
      .then(({ data }) => { if (!cancelled) setInstructors((data || []).filter(p => p.status !== 'Archived' && (!isSuperAdminEmail(p.email) || classes.some(c => String(c.instructor_email || '').toLowerCase() === String(p.email).toLowerCase())))) })
    return () => { cancelled = true }
  }, [classes])
  const instructorName = (p) => `${p.first_name || ''} ${p.last_name || ''}`.trim() || p.email
  const OTHER_INSTRUCTOR = '__other__'
  // Live lab-open days — drives the week-end day in the Week Preview and the
  // weeks counter. Updates in real time when the Lab Open Days toggle changes.
  const { weekEndOffset } = useLabVisibleDays()
  const [editing, setEditing] = useState(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState(null)
  const [form, setForm] = useState({})
  const [enrollmentClass, setEnrollmentClass] = useState(null)
  const [duplicateClass, setDuplicateClass] = useState(null)
  // Holds { cls, enrolledCount } while the themed archive-confirm modal is open.
  const [archiveConfirm, setArchiveConfirm] = useState(null)
  const [showInactive, setShowInactive] = useState(false)
  const [search, setSearch] = useState('')
  // Enrollment per class offering (class_enrollments) — keyed by class_id.
  const { byClass: enrollmentByClass, refresh: refreshEnrollment } = useEnrollmentCounts()
  // Why each former (archived) student left — instructors only. Row security
  // returns nothing to anyone else, and nothing is assumed when no reason was
  // recorded (an archived student is NOT necessarily a graduate).
  const { profile: viewerProfile } = useAuth()
  const canSeeArchiveReasons = viewerProfile?.role === 'Instructor' || viewerProfile?.role === 'Super Admin'
  const { byUserId: archiveInfo } = useArchiveInfo(canSeeArchiveReasons)
  const formerLine = (st) => {
    const reason = canSeeArchiveReasons && st.profile_id ? archiveInfo[st.profile_id]?.reason : null
    return reason ? `${st.name} — ${archiveReasonLabel(reason)}` : st.name
  }
  // Course catalog (syllabus_courses) — the "pick from catalog" search on Add
  // Class. Loaded once; the catalog changes rarely.
  const [catalog, setCatalog] = useState([])
  const [catalogQuery, setCatalogQuery] = useState('')
  const [catalogOpen, setCatalogOpen] = useState(false)
  const catalogWrapRef = useRef(null)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const rows = mustData(await supabase
          .from('syllabus_courses')
          .select('course_id, course_name, credits_lecture, credits_lab, credits_soe, status')
          .order('course_id'), 'syllabus_courses.select') || []
        if (!cancelled) setCatalog(rows.filter(r => !r.status || String(r.status).toLowerCase() === 'active'))
      } catch (err) {
        console.error('Catalog load error:', err)
      }
    })()
    return () => { cancelled = true }
  }, [])
  // Close the catalog dropdown on outside click
  useEffect(() => {
    if (!catalogOpen) return undefined
    const h = (e) => { if (catalogWrapRef.current && !catalogWrapRef.current.contains(e.target)) setCatalogOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [catalogOpen])
  const catalogMatches = useMemo(() => {
    const q = catalogQuery.trim().toLowerCase().replace(/\s+/g, '')
    if (!q) return catalog.slice(0, 12)
    return catalog.filter(c =>
      String(c.course_id || '').toLowerCase().replace(/\s+/g, '').includes(q) ||
      String(c.course_name || '').toLowerCase().includes(catalogQuery.trim().toLowerCase())
    ).slice(0, 12)
  }, [catalog, catalogQuery])

  // Required hours auto-compute: whenever delivery / credits / dates change
  // and the instructor hasn't typed a number of their own, keep hours in
  // step with the program rule (see src/lib/classDelivery.js).
  const autoHours = editing ? computeRequiredHours(form) : 0
  useEffect(() => {
    if (!editing || form.hours_manual) return
    setForm(f => (parseFloat(f.required_hours) === autoHours ? f : { ...f, required_hours: autoHours }))
  }, [editing, autoHours, form.hours_manual]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Fill the form from a catalog course (+ instructor / delivery from its last offering). */
  const pickFromCatalog = (course) => {
    const idNorm = String(course.course_id || '').replace(/\s+/g, '').toUpperCase()
    const past = classes
      .filter(c => String(c.course_id || '').replace(/\s+/g, '').toUpperCase() === idNorm)
      .sort((a, b) => String(b.start_date || '').localeCompare(String(a.start_date || '')))[0]
    setForm(f => ({
      ...f,
      course_id: idNorm,
      course_name: course.course_name || f.course_name,
      credits_lecture: course.credits_lecture ?? '',
      credits_lab: course.credits_lab ?? '',
      instructor: f.instructor || past?.instructor || '',
      instructor_email: f.instructor_email || past?.instructor_email || '',
      delivery: past?.delivery ? normalizeDelivery(past.delivery) : (f.delivery || DEFAULT_DELIVERY),
      requires_volunteer_hours: past ? !!past.requires_volunteer_hours : f.requires_volunteer_hours,
      hours_manual: false,
    }))
    setCatalogQuery(`${idNorm} — ${course.course_name || ''}`)
    setCatalogOpen(false)
  }

  // Convert empty date strings to null for Supabase
  const cleanDates = (data) => {
    const dateFields = ['start_date', 'end_date', 'spring_break_start', 'spring_break_end', 'finals_start', 'finals_end', 'last_drop_date', 'last_withdraw_date']
    dateFields.forEach(f => { if (!data[f] || data[f] === '') data[f] = null })
    return data
  }

  const startAdd = () => {
    setForm({
      course_id: '', course_name: '', required_hours: 0, instructor: '', instructor_email: '',
      semester: '', status: 'Active', tracking_type: 'None',   // tracker retired 2026-09 — every class is 'None'
      requires_volunteer_hours: false,
      delivery: DEFAULT_DELIVERY, credits_lecture: '', credits_lab: '',
      hours_manual: false,   // form-only: true once the instructor types hours by hand
      term_id: '', runs: 'full', override_term_dates: false,
      last_drop_date: '', last_withdraw_date: '',
      start_date: '', end_date: '',
      spring_break_start: '', spring_break_end: '', finals_start: '', finals_end: ''
    })
    setCatalogQuery('')
    setCatalogOpen(false)
    // Default to the current term; dates follow from it.
    if (currentTerm) setForm(f => applyTermDates({ ...f, term_id: currentTerm.term_id, semester: currentTerm.name }))
    setEditing('new')
  }

  const startEdit = (cls) => {
    const seed = {
      delivery: normalizeDelivery(cls.delivery), credits_lecture: cls.credits_lecture ?? '', credits_lab: cls.credits_lab ?? '',
      start_date: cls.start_date ? String(cls.start_date).substring(0, 10) : '', end_date: cls.end_date ? String(cls.end_date).substring(0, 10) : '',
    }
    // Keep a stored number that doesn't match the rule (e.g. a deliberate override) instead of silently rewriting it.
    const storedHours = parseFloat(cls.required_hours) || 0
    const manual = storedHours !== computeRequiredHours(seed)
    setForm({
      class_id: cls.class_id,
      course_id: cls.course_id || '',
      course_name: cls.course_name || '',
      required_hours: cls.required_hours || 0,
      instructor: cls.instructor || '',
      semester: cls.semester || '',
      instructor_email: cls.instructor_email || '',
      status: cls.status || 'Active',
      tracking_type: 'None',   // tracker retired 2026-09 — saving normalises every class to 'None'
      requires_volunteer_hours: cls.requires_volunteer_hours || false,
      delivery: seed.delivery, credits_lecture: seed.credits_lecture, credits_lab: seed.credits_lab,
      hours_manual: manual,
      term_id: cls.term_id || (terms.find(t => t.name === cls.semester)?.term_id || ''),
      runs: cls.runs || inferRuns(cls, termById.get(cls.term_id) || terms.find(t => t.name === cls.semester)),
      override_term_dates: !!cls.override_term_dates,
      last_drop_date: cls.last_drop_date ? String(cls.last_drop_date).substring(0, 10) : '',
      last_withdraw_date: cls.last_withdraw_date ? String(cls.last_withdraw_date).substring(0, 10) : '',
      start_date: cls.start_date ? String(cls.start_date).substring(0, 10) : '',
      end_date: cls.end_date ? String(cls.end_date).substring(0, 10) : '',
      spring_break_start: cls.spring_break_start ? String(cls.spring_break_start).substring(0, 10) : '',
      spring_break_end: cls.spring_break_end ? String(cls.spring_break_end).substring(0, 10) : '',
      finals_start: cls.finals_start ? String(cls.finals_start).substring(0, 10) : '',
      finals_end: cls.finals_end ? String(cls.finals_end).substring(0, 10) : '',
    })
    setEditing(cls)
  }

  const handleSave = async () => {
    try {
      const data = cleanDates({ ...form })
      delete data.hours_manual                       // form-only
      if (data.term_id) { const t = termById.get(data.term_id); if (t) data.semester = t.name } else data.term_id = null
      data.runs = ['full', 'first', 'second'].includes(data.runs) ? data.runs : 'full'
      data.override_term_dates = !!data.override_term_dates
      data.instructor_email = data.instructor_email ? String(data.instructor_email).toLowerCase() : null
      data.instructor = String(data.instructor || '').trim()
      data.delivery = normalizeDelivery(data.delivery)
      data.credits_lecture = data.credits_lecture === '' || data.credits_lecture == null ? null : parseFloat(data.credits_lecture)
      data.credits_lab = data.credits_lab === '' || data.credits_lab == null ? null : parseFloat(data.credits_lab)
      if (editing === 'new') {
        delete data.class_id
        await actions.addItem(data)
      } else {
        delete data.class_id
        await actions.updateItem(form.class_id, data)
      }
      setEditing(null)
      setForm({})
      refresh()
    } catch {}
  }

  const handleDelete = (id) => setConfirmDeleteId(id)
  const deleteConfirmed = async () => {
    const id = confirmDeleteId
    setConfirmDeleteId(null)
    if (id == null) return
    try {
      await actions.deleteItem(id)
      refresh()
    } catch {}
  }

  // Quick Active⇄Inactive toggle from the Actions column (no edit modal).
  // Inactive classes are hidden from students everywhere (Weekly Labs, Lab
  // Signup, Time Clock, Dashboard all filter status='Active') while the row
  // and all linked history are preserved — i.e. this is the "archive" action.
  // Reactivating, or archiving an empty class, is instant. Archiving a class
  // that still has enrolled students opens a themed confirm modal first.
  const performToggle = async (cls) => {
    const newStatus = cls.status === 'Active' ? 'Inactive' : 'Active'
    try {
      await actions.updateItem(cls.class_id, { status: newStatus })
      refresh()
    } catch {}
  }

  const handleToggleStatus = (cls, enrolledCount = 0) => {
    const archiving = cls.status === 'Active'
    if (archiving && enrolledCount > 0) {
      setArchiveConfirm({ cls, enrolledCount })
      return
    }
    performToggle(cls)
  }

  // Week preview for the form
  const weekPreview = useMemo(() => {
    if (!form.start_date || !form.end_date) return []
    return calculateWeeks(
      form.start_date, form.end_date,
      form.spring_break_start, form.spring_break_end,
      form.finals_start, form.finals_end,
      weekEndOffset
    )
  }, [form.start_date, form.end_date, form.spring_break_start, form.spring_break_end, form.finals_start, form.finals_end, weekEndOffset])

  const normalWeekCount = weekPreview.filter(w => w.type === 'normal').length

  // Filtered + search
  const displayedClasses = useMemo(() => {
    let result = classes
    if (!showInactive) result = result.filter(c => c.status !== 'Inactive')
    if (search.trim()) {
      const s = search.toLowerCase()
      result = result.filter(cls => {
        const fieldMatch = [
          cls.class_id, cls.course_id, cls.course_name,
          cls.instructor, cls.semester, cls.status,
          String(cls.required_hours ?? '')
        ].some(v => String(v || '').toLowerCase().includes(s))
        const enrolledTokens = enrollmentByClass.get(cls.class_id) || []
        const enrollMatch = enrolledTokens.some(t =>
          t.name.toLowerCase().includes(s) || t.email.toLowerCase().includes(s)
        )
        return fieldMatch || enrollMatch
      })
    }
    return result
  }, [classes, showInactive, search, enrollmentByClass])

  const inactiveCount = classes.filter(c => c.status === 'Inactive').length

  if (loading) {
    return (
      <div className="settings-loading">
        <Loader2 size={20} className="mx-auto mb-2 animate-spin" aria-hidden="true" />
        <p className="text-sm">Loading classes…</p>
      </div>
    )
  }

  // Header right-side actions
  const headerActions = (
    <>
      <div className="relative">
        <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-surface-400" aria-hidden="true" />
        <input
          type="text"
          value={search}
          onChange={e => setSearch(e.target.value)}
          placeholder="Search classes or students…"
          className="input text-xs pl-7 w-48"
          aria-label="Search classes or students"
        />
      </div>
      {inactiveCount > 0 && (
        <button
          type="button"
          onClick={() => setShowInactive(v => !v)}
          className={`flex items-center gap-1.5 px-2.5 py-1.5 min-h-[44px] rounded-lg text-xs font-medium transition-colors border ${
            showInactive
              ? 'bg-surface-100 text-surface-700 border-surface-200'
              : 'bg-white text-surface-400 border-surface-200 hover:text-surface-600'
          }`}
          title={showInactive ? 'Hide inactive classes' : `Show ${inactiveCount} inactive class${inactiveCount !== 1 ? 'es' : ''}`}
        >
          {showInactive ? <EyeOff size={12} aria-hidden="true" /> : <Eye size={12} aria-hidden="true" />}
          {showInactive ? 'Hide Inactive' : `+${inactiveCount} Inactive`}
        </button>
      )}
      <button
        type="button"
        onClick={startAdd}
        className="text-xs text-brand-600 font-medium hover:underline flex items-center gap-1 px-2 py-1 rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
      >
        <Plus size={12} aria-hidden="true" /> Add Class
      </button>
    </>
  )

  const titleCount = displayedClasses.length === classes.length
    ? classes.length
    : `${displayedClasses.length} of ${classes.length}`

  return (
    <div className="space-y-4">
      <ConfirmDialog
        open={confirmDeleteId != null}
        title="Delete this class?"
        message="Students will need to be re-enrolled in any replacement class. This cannot be undone."
        confirmLabel="Delete class"
        cancelLabel="Cancel"
        onConfirm={deleteConfirmed}
        onClose={() => setConfirmDeleteId(null)}
      />
      <SettingCard
        icon={GraduationCap}
        title="Classes"
        count={titleCount}
        actions={headerActions}
      >
        {/* Add/Edit Form */}
        {editing && (
          <div className="px-4 py-4 bg-brand-50 border-b border-brand-100 space-y-3">
            <div className="text-xs font-semibold text-brand-700">
              {editing === 'new' ? 'Add New Class' : `Edit ${form.course_id}`}
            </div>

            {editing === 'new' && (
              <div ref={catalogWrapRef} className="relative">
                <label htmlFor="st-fld-catalog-pick" className="text-[10px] text-surface-500 font-medium">Pick from course catalog</label>
                <div className="relative">
                  <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-surface-400" aria-hidden="true" />
                  <input
                    id="st-fld-catalog-pick"
                    value={catalogQuery}
                    onChange={e => { setCatalogQuery(e.target.value); setCatalogOpen(true) }}
                    onFocus={() => setCatalogOpen(true)}
                    onKeyDown={e => { if (e.key === 'Escape') setCatalogOpen(false); if (e.key === 'Enter' && catalogOpen && catalogMatches[0]) { e.preventDefault(); pickFromCatalog(catalogMatches[0]) } }}
                    role="combobox" aria-expanded={catalogOpen} aria-controls="st-catalog-list" aria-autocomplete="list"
                    aria-describedby="st-catalog-help"
                    placeholder={catalog.length ? 'Type a course number or name… (or enter the class manually below)' : 'Catalog is empty — enter the class manually below'}
                    className="input text-sm pl-8 min-h-[44px]"
                    autoComplete="off"
                  />
                </div>
                <p id="st-catalog-help" className="text-[10px] text-surface-500 mt-0.5">
                  Fills the course ID, name and credits from the catalog, and the instructor and delivery from the last time it was offered. Everything can still be changed below.
                </p>
                {catalogOpen && catalogMatches.length > 0 && (
                  <ul id="st-catalog-list" role="listbox" aria-label="Catalog courses"
                    className="absolute z-20 mt-1 w-full max-h-64 overflow-y-auto bg-white border border-surface-200 rounded-lg shadow-lg divide-y divide-surface-100">
                    {catalogMatches.map(c => (
                      <li key={c.course_id} role="option" aria-selected={false}>
                        <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => pickFromCatalog(c)}
                          className="w-full text-left px-3 py-2 min-h-[44px] hover:bg-brand-50 focus:outline-none focus-visible:bg-brand-50 flex items-center justify-between gap-3">
                          <span><span className="font-semibold text-sm text-surface-900">{c.course_id}</span> <span className="text-xs text-surface-600">{c.course_name}</span></span>
                          <span className="text-[10px] text-surface-400 whitespace-nowrap">{parseFloat(c.credits_lecture) || 0} lec / {parseFloat(c.credits_lab) || 0} lab</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <label htmlFor="st-fld-course-id-1" className="text-[10px] text-surface-500 font-medium">Course ID *</label>
                <input id="st-fld-course-id-1" value={form.course_id} onChange={e => setForm(f => ({ ...f, course_id: e.target.value }))}
                  className="input text-sm" placeholder="RICT1630" />
              </div>
              <div className="col-span-2 md:col-span-1">
                <label htmlFor="st-fld-course-name-2" className="text-[10px] text-surface-500 font-medium">Course Name</label>
                <input id="st-fld-course-name-2" value={form.course_name} onChange={e => setForm(f => ({ ...f, course_name: e.target.value }))}
                  className="input text-sm" placeholder="Production Automation" />
              </div>
              <div>
                <label htmlFor="st-fld-required-hours-wk-3" className="text-[10px] text-surface-500 font-medium">
                  Required Hours/wk
                  {!form.hours_manual && <span className="ml-1 text-[9px] font-bold uppercase tracking-wide text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-1.5">auto</span>}
                </label>
                <input id="st-fld-required-hours-wk-3" type="number" step="0.5" min="0" value={form.required_hours}
                  onChange={e => setForm(f => ({ ...f, required_hours: parseFloat(e.target.value) || 0, hours_manual: true }))}
                  aria-describedby="st-fld-required-hours-help"
                  className="input text-sm" />
                <p id="st-fld-required-hours-help" className="text-[10px] text-surface-500 mt-0.5 leading-snug">
                  {form.hours_manual
                    ? <>Entered by hand. Rule says {autoHours}. <button type="button" onClick={() => setForm(f => ({ ...f, hours_manual: false }))} className="underline text-brand-700 min-h-[24px]">Use {autoHours}</button></>
                    : explainRequiredHours(form)}
                </p>
              </div>
              <div>
                <label htmlFor="st-fld-instructor-4" className="text-[10px] text-surface-500 font-medium">Instructor</label>
                {(() => {
                  const linked = form.instructor_email && instructors.some(p => String(p.email).toLowerCase() === String(form.instructor_email).toLowerCase())
                  const value = linked ? String(form.instructor_email).toLowerCase() : (form.instructor || form.instructor_email ? OTHER_INSTRUCTOR : '')
                  return (
                    <>
                      <select id="st-fld-instructor-4" value={value}
                        onChange={e => {
                          const v = e.target.value
                          if (v === OTHER_INSTRUCTOR) { setForm(f => ({ ...f, instructor_email: '', instructor: linked ? '' : f.instructor })); return }
                          const p = instructors.find(x => String(x.email).toLowerCase() === v)
                          setForm(f => ({ ...f, instructor_email: p ? String(p.email).toLowerCase() : '', instructor: p ? instructorName(p) : '' }))
                        }}
                        className="input text-sm" aria-describedby="st-fld-instructor-help">
                        <option value="">— pick an instructor —</option>
                        {instructors.map(p => <option key={p.email} value={String(p.email).toLowerCase()}>{instructorName(p)}</option>)}
                        <option value={OTHER_INSTRUCTOR}>Other (not a CMMS user)…</option>
                      </select>
                      {value === OTHER_INSTRUCTOR && (
                        <input aria-label="Instructor name" value={form.instructor} onChange={e => setForm(f => ({ ...f, instructor: e.target.value, instructor_email: '' }))}
                          className="input text-sm mt-1" placeholder="D. Johnson" />
                      )}
                      <p id="st-fld-instructor-help" className="text-[10px] text-surface-500 mt-0.5">
                        {linked ? 'Linked to a profile — the syllabus fills in their contact details.' : 'A typed name has no profile link; the syllabus will ask for contact details.'}
                      </p>
                    </>
                  )
                })()}
              </div>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <label htmlFor="st-fld-delivery" className="text-[10px] text-surface-500 font-medium">Delivery *</label>
                <select id="st-fld-delivery" value={form.delivery || DEFAULT_DELIVERY} onChange={e => setForm(f => ({ ...f, delivery: e.target.value }))} className="input text-sm">
                  {DELIVERY_OPTIONS.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="st-fld-credits-lecture" className="text-[10px] text-surface-500 font-medium">Lecture credits</label>
                <input id="st-fld-credits-lecture" type="number" step="0.5" min="0" value={form.credits_lecture ?? ''} onChange={e => setForm(f => ({ ...f, credits_lecture: e.target.value }))} className="input text-sm" placeholder="0" />
              </div>
              <div>
                <label htmlFor="st-fld-credits-lab" className="text-[10px] text-surface-500 font-medium">Lab credits</label>
                <input id="st-fld-credits-lab" type="number" step="0.5" min="0" value={form.credits_lab ?? ''} onChange={e => setForm(f => ({ ...f, credits_lab: e.target.value }))} className="input text-sm" placeholder="0" />
              </div>
              <div className="flex items-end pb-1.5">
                <p className="text-[10px] text-surface-500 leading-snug">
                  Face-to-Face: 1 hr/lecture cr + 2 hr/lab cr · Hybrid: 2 hr/lab cr · Online: 0 · 8-week sections ×2
                </p>
              </div>
            </div>

            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <label htmlFor="st-fld-semester-5" className="text-[10px] text-surface-500 font-medium">Semester (term) *</label>
                <select id="st-fld-semester-5" value={form.term_id || (form.semester ? `legacy:${form.semester}` : '')}
                  onChange={e => {
                    const v = e.target.value
                    if (v.startsWith('legacy:')) { setForm(f => ({ ...f, term_id: '', semester: v.slice(7) })); return }
                    setForm(f => applyTermDates({ ...f, term_id: v, semester: termById.get(v)?.name || f.semester }))
                  }}
                  className="input text-sm" aria-describedby="st-fld-semester-help">
                  {!form.term_id && !form.semester && <option value="">— pick a term —</option>}
                  {sortTerms(terms).filter(t => t.status !== 'Archived' || t.term_id === form.term_id).map(t => (
                    <option key={t.term_id} value={t.term_id}>{t.name}{currentTerm?.term_id === t.term_id ? ' (current)' : ''}</option>
                  ))}
                  {legacySemesters.map(n => <option key={n} value={`legacy:${n}`}>{n} (no term calendar)</option>)}
                </select>
                <p id="st-fld-semester-help" className="text-[10px] text-surface-500 mt-0.5">Terms are set up under Settings → Terms.</p>
              </div>
              <div>
                <label htmlFor="st-fld-runs" className="text-[10px] text-surface-500 font-medium">Runs</label>
                <select id="st-fld-runs" value={form.runs || 'full'} onChange={e => setForm(f => applyTermDates({ ...f, runs: e.target.value }))} className="input text-sm">
                  {Object.entries(RUNS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="st-fld-status-6" className="text-[10px] text-surface-500 font-medium">Status</label>
                <select id="st-fld-status-6" value={form.status} onChange={e => setForm(f => ({ ...f, status: e.target.value }))} className="input text-sm">
                  <option>Active</option>
                  <option>Inactive</option>
                </select>
              </div>
              <div className="flex items-end pb-1.5">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={form.requires_volunteer_hours || false}
                    onChange={e => setForm(f => ({ ...f, requires_volunteer_hours: e.target.checked }))}
                    className="w-4 h-4 rounded border-surface-300 text-purple-600 focus:ring-purple-500"
                  />
                  <span className="text-xs font-medium text-surface-700">Requires Volunteer Hours</span>
                </label>
              </div>
            </div>

            {(() => {
              const term = termById.get(form.term_id)
              const locked = !!term && !form.override_term_dates
              const diverges = !!term && form.override_term_dates && !classMatchesTerm(form, term)
              // applyTermDates() is a no-op while overriding or with no term, so
              // changing "Runs" leaves the dates untouched and nothing says so —
              // a class ends up claiming First 8 weeks while holding second-half
              // dates. Flag it where the choice is made.
              const runsVsDates = (() => {
                const declared = ['full', 'first', 'second'].includes(form.runs) ? form.runs : null
                if (!declared || !form.start_date || !form.end_date) return null
                const implied = inferRuns(form, term)
                return implied === declared ? null : { declared, implied }
              })()
              return (
                <>
                  <div className="flex items-center gap-4 flex-wrap">
                    {term ? (
                      <label className="flex items-center gap-2 cursor-pointer select-none min-h-[44px]" title="Keep this class on its own calendar (e.g. Discovery Academy runs on the high-school schedule)">
                        <input type="checkbox" checked={!!form.override_term_dates}
                          onChange={e => setForm(f => e.target.checked ? { ...f, override_term_dates: true } : applyTermDates({ ...f, override_term_dates: false }))}
                          className="w-4 h-4 rounded border-surface-300 text-amber-600 focus:ring-amber-500" />
                        <span className="text-xs font-medium text-surface-700">Override term dates <span className="font-normal text-surface-500">(own calendar, e.g. Discovery Academy)</span></span>
                      </label>
                    ) : (
                      <p className="text-[11px] text-surface-500">No term calendar for this semester — dates are entered by hand. Add the term under Settings → Terms to manage them in one place.</p>
                    )}
                    {locked && <span className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-full px-2 py-0.5">Dates from {term.name} · {RUNS[form.runs || 'full']}</span>}
                    {diverges && <span className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-2 py-0.5">Differs from {term.name}</span>}
                  </div>

                  {/* The dates below contradict the Runs value above. */}
                  {runsVsDates && (
                    <div className="flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2" role="status">
                      <p className="text-[11px] text-amber-800">
                        Set to <strong>{RUNS[runsVsDates.declared]}</strong>, but the dates below are{' '}
                        {RUNS[runsVsDates.implied].toLowerCase()} dates.{' '}
                        {form.override_term_dates
                          ? 'Because this class overrides term dates, changing "Runs" does not move them — edit the dates by hand or untick the override.'
                          : term
                            ? 'Re-pick "Runs" to pull the term\'s dates.'
                            : 'No term calendar for this semester, so the dates are entered by hand.'}
                      </p>
                      {term && (
                        <button type="button"
                          onClick={() => setForm(f => ({
                            ...f,
                            ...datesForRuns(term, f.runs || 'full'),
                            ...calendarFromTerm(term, { runs: f.runs || 'full' }),
                          }))}
                          className="shrink-0 px-2.5 py-1.5 min-h-[44px] text-[11px] font-semibold text-amber-800 border border-amber-300 rounded-lg hover:bg-amber-100 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
                          Use {RUNS[runsVsDates.declared].toLowerCase()} dates
                        </button>
                      )}
                    </div>
                  )}

                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
                    <div>
                      <label htmlFor="st-fld-start-date-8" className="text-[10px] text-surface-500 font-medium">Start Date *</label>
                      <input id="st-fld-start-date-8" type="date" value={form.start_date} onChange={e => setForm(f => ({ ...f, start_date: e.target.value }))} disabled={locked} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
                    </div>
                    <div>
                      <label htmlFor="st-fld-end-date-9" className="text-[10px] text-surface-500 font-medium">End Date *</label>
                      <input id="st-fld-end-date-9" type="date" value={form.end_date} onChange={e => setForm(f => ({ ...f, end_date: e.target.value }))} disabled={locked} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
                    </div>
                    <div>
                      <label htmlFor="st-fld-last-drop" className="text-[10px] text-surface-500 font-medium">Last day to drop</label>
                      <input id="st-fld-last-drop" type="date" value={form.last_drop_date || ''} onChange={e => setForm(f => ({ ...f, last_drop_date: e.target.value }))} className="input text-sm" aria-describedby="st-fld-drop-help" />
                    </div>
                    <div>
                      <label htmlFor="st-fld-last-withdraw" className="text-[10px] text-surface-500 font-medium">Last day to withdraw (W)</label>
                      <input id="st-fld-last-withdraw" type="date" value={form.last_withdraw_date || ''} onChange={e => setForm(f => ({ ...f, last_withdraw_date: e.target.value }))} className="input text-sm" aria-describedby="st-fld-drop-help" />
                    </div>
                  </div>
                  <p id="st-fld-drop-help" className="text-[10px] text-surface-500 -mt-1">Drop / withdraw deadlines depend on this class's start date — copy them from the college calendar. The syllabus reads them from here.</p>
                </>
              )
            })()}

            {form.start_date && form.end_date && (
              <div className="flex items-center gap-2 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5">
                <Calendar size={13} aria-hidden="true" />
                Start/End dates determine the class week calendar (All Done, Time Cards reports, Lab Signup, WOC Ratio). Weeks run Monday–{weekEndDayName(weekEndOffset)} (set by Lab Open Days).
              </div>
            )}

            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              <div>
                <label htmlFor="st-fld-spring-break-start-10" className="text-[10px] text-surface-500 font-medium">Spring Break Start</label>
                <input id="st-fld-spring-break-start-10" type="date" value={form.spring_break_start} onChange={e => setForm(f => ({ ...f, spring_break_start: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
              </div>
              <div>
                <label htmlFor="st-fld-spring-break-end-11" className="text-[10px] text-surface-500 font-medium">Spring Break End</label>
                <input id="st-fld-spring-break-end-11" type="date" value={form.spring_break_end} onChange={e => setForm(f => ({ ...f, spring_break_end: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
              </div>
              <div>
                <label htmlFor="st-fld-finals-start-12" className="text-[10px] text-surface-500 font-medium">Finals Start</label>
                <input id="st-fld-finals-start-12" type="date" value={form.finals_start} onChange={e => setForm(f => ({ ...f, finals_start: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
              </div>
              <div>
                <label htmlFor="st-fld-finals-end-13" className="text-[10px] text-surface-500 font-medium">Finals End</label>
                <input id="st-fld-finals-end-13" type="date" value={form.finals_end} onChange={e => setForm(f => ({ ...f, finals_end: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
              </div>
            </div>

            {weekPreview.length > 0 && (
              <div className="bg-white border border-surface-200 rounded-lg p-3">
                <div className="text-xs font-semibold text-surface-700 flex items-center gap-1.5 mb-2">
                  <Calendar size={13} className="text-brand-500" aria-hidden="true" />
                  Week Preview ({normalWeekCount} weeks)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {weekPreview.map((w, i) => (
                    <div key={i} className={`text-center px-2 py-1.5 rounded-lg text-[10px] font-medium border min-w-[60px] ${
                      w.type === 'spring_break' ? 'bg-blue-50 border-blue-200 text-blue-700' :
                      w.type === 'finals' ? 'bg-red-50 border-red-200 text-red-700' :
                      'bg-emerald-50 border-emerald-200 text-emerald-700'
                    }`}>
                      <div className="font-bold">{w.num}</div>
                      <div className="opacity-75">{w.start}–{w.end}</div>
                    </div>
                  ))}
                </div>
                <div className="flex gap-3 mt-2 text-[10px] text-surface-500">
                  <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded bg-emerald-200" aria-hidden="true" /> Class Week</span>
                  {weekPreview.some(w => w.type === 'spring_break') && (
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded bg-blue-200" aria-hidden="true" /> Spring Break</span>
                  )}
                  {weekPreview.some(w => w.type === 'finals') && (
                    <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 rounded bg-red-200" aria-hidden="true" /> Finals</span>
                  )}
                </div>
              </div>
            )}

            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleSave}
                disabled={actions.saving}
                className="px-3 py-1.5 rounded-lg bg-brand-600 text-white text-xs font-medium flex items-center gap-1 hover:bg-brand-700 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
              >
                {actions.saving ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <CheckCircle2 size={12} aria-hidden="true" />} Save
              </button>
              <button
                type="button"
                onClick={() => { setEditing(null); setForm({}) }}
                className="px-3 py-1.5 rounded-lg bg-surface-100 text-surface-600 text-xs hover:bg-surface-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Classes Table */}
        {displayedClasses.length === 0 ? (
          <div className="text-center py-8 text-surface-400 text-sm">
            {search ? 'No classes match your search' : 'No classes configured yet'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-surface-50 text-left">
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">ID</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Course ID</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Course Name</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Hrs/wk</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Weeks</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Instructor</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Semester</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Dates</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Enrolled</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600">Status</th>
                  <th scope="col" className="px-4 py-2 text-xs font-semibold text-surface-600 w-32">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-100">
                {displayedClasses.map(cls => {
                  const wks = countClassWeeks(cls, weekEndOffset)
                  const enrolledStudents = enrollmentByClass.get(cls.class_id) || []
                  const activeStudents = enrolledStudents.filter(s => !s.archived)
                  const formerStudents = enrolledStudents.filter(s => s.archived)
                  const enrolledCount = activeStudents.length
                  const formerCount = formerStudents.length
                  const isInactive = cls.status === 'Inactive'
                  return (
                    <tr key={cls.class_id} className={`hover:bg-surface-50 ${isInactive ? 'opacity-50' : ''}`}>
                      <td className="px-4 py-2 text-xs font-mono text-surface-400">{cls.class_id}</td>
                      <td className="px-4 py-2 font-medium">{cls.course_id || '—'}</td>
                      <td className="px-4 py-2 text-surface-600 max-w-[180px] truncate">{cls.course_name || '—'}</td>
                      <td className="px-4 py-2 text-center">
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700">
                          {cls.required_hours || 0} hrs/wk
                        </span>
                      </td>
                      <td className="px-4 py-2 text-center">
                        {wks !== null ? (
                          <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700">
                            {wks} wks
                          </span>
                        ) : (
                          <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-red-50 text-red-500">
                            No dates
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2 text-surface-600">{cls.instructor || '—'}</td>
                      <td className="px-4 py-2 text-surface-500 text-xs whitespace-nowrap">
                        {cls.semester || '—'}
                        {cls.runs && cls.runs !== 'full' && <span className="ml-1.5 inline-flex px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-surface-100 text-surface-600 border border-surface-200">{RUNS_SHORT[cls.runs]}</span>}
                        {cls.override_term_dates && <span className="ml-1.5 inline-flex px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200" title="Keeps its own calendar">own dates</span>}
                      </td>
                      <td className="px-4 py-2 text-xs text-surface-400">
                        {cls.start_date ? `${String(cls.start_date).substring(0, 10)} → ${String(cls.end_date || '').substring(0, 10)}` : '—'}
                      </td>
                      <td className="px-4 py-2 text-center">
                        {(enrolledCount > 0 || formerCount > 0) ? (
                          <div className="inline-flex items-center justify-center gap-1 flex-wrap">
                            {enrolledCount > 0 && (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 cursor-default"
                                title={`Currently enrolled:\n${activeStudents.map(s => s.name).join('\n')}`}
                                aria-label={`${enrolledCount} currently enrolled`}
                              >
                                <Users size={10} aria-hidden="true" /> {enrolledCount}
                              </span>
                            )}
                            {formerCount > 0 && (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-surface-100 text-surface-500 border border-surface-200 cursor-default"
                                title={`Former students (archived):\n${formerStudents.map(formerLine).join('\n')}`}
                                aria-label={`${formerCount} former student${formerCount !== 1 ? 's' : ''} (archived)`}
                              >
                                <History size={10} aria-hidden="true" /> {formerCount}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-xs text-surface-300">—</span>
                        )}
                      </td>
                      <td className="px-4 py-2">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${
                            cls.status === 'Active' ? 'bg-emerald-100 text-emerald-800' : 'bg-surface-100 text-surface-500'
                          }`}>{cls.status}</span>
                          {cls.requires_volunteer_hours && (
                            <span className="inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium bg-purple-50 text-purple-700 border border-purple-200">
                              Volunteer
                            </span>
                          )}
                          {(() => {
                            const d = normalizeDelivery(cls.delivery)
                            const cls2 = d === 'Online' ? 'bg-sky-50 text-sky-700 border-sky-200' : d === 'Face-to-Face' ? 'bg-indigo-50 text-indigo-700 border-indigo-200' : 'bg-surface-100 text-surface-600 border-surface-200'
                            return <span className={`inline-flex px-2 py-0.5 rounded-full text-[10px] font-medium border ${cls2}`}>{d}</span>
                          })()}
                        </div>
                      </td>
                      <td className="px-4 py-2">
                        <div className="flex gap-1">
                          <button type="button" onClick={() => setEnrollmentClass(cls)}
                            title="Manage Enrollment" aria-label={`Manage enrollment for ${cls.course_id}`}
                            className="p-1 rounded hover:bg-blue-50 text-surface-400 hover:text-blue-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center">
                            <Users size={13} aria-hidden="true" />
                          </button>
                          <button type="button" onClick={() => setDuplicateClass(cls)}
                            title="Duplicate Class (new semester)" aria-label={`Duplicate ${cls.course_id} for new semester`}
                            className="p-1 rounded hover:bg-violet-50 text-surface-400 hover:text-violet-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center">
                            <Copy size={13} aria-hidden="true" />
                          </button>
                          <button type="button" onClick={() => handleToggleStatus(cls, enrolledCount)}
                            disabled={actions.saving}
                            title={isInactive ? 'Reactivate Class (show to students)' : 'Archive Class (hide from students)'}
                            aria-label={isInactive
                              ? `Reactivate ${cls.course_id} — currently inactive, show to students`
                              : `Archive ${cls.course_id} — currently active, hide from students`}
                            className={`p-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded text-surface-400 disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                              isInactive
                                ? 'hover:bg-emerald-50 hover:text-emerald-600'
                                : 'hover:bg-amber-50 hover:text-amber-600'
                            }`}>
                            {isInactive
                              ? <ArchiveRestore size={13} aria-hidden="true" />
                              : <Archive size={13} aria-hidden="true" />}
                          </button>
                          <button type="button" onClick={() => startEdit(cls)}
                            title="Edit Class" aria-label={`Edit ${cls.course_id}`}
                            className="p-1 rounded hover:bg-surface-100 text-surface-400 hover:text-brand-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center">
                            <Edit3 size={13} aria-hidden="true" />
                          </button>
                          <button type="button" onClick={() => handleDelete(cls.class_id)}
                            title="Delete Class" aria-label={`Delete ${cls.course_id}`}
                            className="p-1 rounded hover:bg-red-50 text-surface-400 hover:text-red-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px] min-w-[44px] inline-flex items-center justify-center">
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </SettingCard>

      {/* Enrollment Modal */}
      {enrollmentClass && (
        <EnrollmentModal
          cls={enrollmentClass}
          onClose={() => setEnrollmentClass(null)}
          onSaved={refreshEnrollment}
        />
      )}

      {/* Duplicate Modal */}
      {duplicateClass && (
        <DuplicateClassModal
          cls={duplicateClass}
          actions={actions}
          terms={terms}
          onClose={() => setDuplicateClass(null)}
          onSaved={() => { setDuplicateClass(null); refresh() }}
        />
      )}

      {/* Archive (deactivate) confirm — themed, only shown for enrolled classes */}
      <ClassArchiveConfirmModal
        confirm={archiveConfirm}
        saving={actions.saving}
        onCancel={() => setArchiveConfirm(null)}
        onConfirm={async () => {
          const cls = archiveConfirm?.cls
          if (cls) await performToggle(cls)
          setArchiveConfirm(null)
        }}
      />
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// ARCHIVE CLASS CONFIRM MODAL
// Themed confirmation (matches the Lab Access dialog) shown when archiving a
// class that still has enrolled students. Reuses the shared settings-modal-*
// styles + useDialogA11y (focus trap, Escape to close, focus return).
// ═══════════════════════════════════════════════════════════════════════════════

function ClassArchiveConfirmModal({ confirm, saving, onCancel, onConfirm }) {
  const isOpen = !!confirm
  const dialogRef = useDialogA11y(isOpen, onCancel)
  const titleId = useId()
  const descId = useId()

  if (!isOpen) return null
  const { cls, enrolledCount } = confirm
  const label = cls.course_id || cls.class_id
  const plural = enrolledCount !== 1

  return (
    <div
      className="settings-modal-overlay"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="settings-modal"
      >
        <header className="settings-modal-header settings-modal-header--warn">
          <span className="settings-modal-header-icon-wrap">
            <Archive size={20} aria-hidden="true" />
          </span>
          <h3 id={titleId} className="settings-modal-title">
            Archive {label}?
          </h3>
        </header>

        <div className="settings-modal-body" id={descId}>
          <div className="settings-modal-warning">
            <AlertTriangle size={18} className="settings-modal-warning-icon" aria-hidden="true" />
            <p className="settings-modal-warning-text">
              This class will be <strong>hidden from {enrolledCount} enrolled
              student{plural ? 's' : ''}</strong> across Weekly Labs, Lab Signup,
              the Time Clock kiosk, and the Dashboard.
            </p>
          </div>
          <p className="settings-modal-text">
            <strong>All existing data is preserved</strong> — work history, hours,
            and signups stay intact. You can reactivate this class at any time from
            the same button.
          </p>
        </div>

        <footer className="settings-modal-footer">
          <button
            type="button"
            className="settings-modal-btn settings-modal-btn--secondary"
            onClick={onCancel}
            disabled={saving}
          >
            Cancel
          </button>
          <button
            type="button"
            className="settings-modal-btn settings-modal-btn--warn"
            onClick={onConfirm}
            disabled={saving}
          >
            {saving
              ? <Loader2 size={14} className="animate-spin" aria-hidden="true" />
              : <Archive size={14} aria-hidden="true" />}
            Archive Class
          </button>
        </footer>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// DUPLICATE CLASS MODAL (preserved as-is)
// ═══════════════════════════════════════════════════════════════════════════════

function DuplicateClassModal({ cls, actions, terms = [], onClose, onSaved }) {
  const dialogRef = useDialogA11y(true, onClose)
  // Live lab-open days — keeps this modal's Week Preview consistent with the
  // Classes-tab preview and the actual tracker weeks.
  const { weekEndOffset } = useLabVisibleDays()
  // Pick the target term; the class keeps its "runs" and inherits the dates
  // (unless the source class kept its own calendar).
  const termById = useMemo(() => new Map(terms.map(t => [t.term_id, t])), [terms])
  const applyTermDates = (f) => {
    const t = termById.get(f.term_id)
    if (!t || f.override_term_dates) return f
    return { ...f, semester: t.name, ...datesForRuns(t, f.runs || 'full'), ...calendarFromTerm(t, { runs: f.runs || 'full' }) }
  }
  const [form, setForm] = useState({
    term_id: '',
    runs: cls.runs || 'full',
    override_term_dates: !!cls.override_term_dates,
    semester: '',
    start_date: '',
    end_date: '',
    spring_break_start: '',
    spring_break_end: '',
    finals_start: '',
    finals_end: '',
  })
  const [saving, setSaving] = useState(false)

  const cleanDates = (data) => {
    const dateFields = ['start_date', 'end_date', 'spring_break_start', 'spring_break_end', 'finals_start', 'finals_end']
    dateFields.forEach(f => { if (!data[f] || data[f] === '') data[f] = null })
    return data
  }

  const weekPreview = useMemo(() => {
    if (!form.start_date || !form.end_date) return []
    return calculateWeeks(
      form.start_date, form.end_date,
      form.spring_break_start, form.spring_break_end,
      form.finals_start, form.finals_end,
      weekEndOffset
    )
  }, [form.start_date, form.end_date, form.spring_break_start, form.spring_break_end, form.finals_start, form.finals_end, weekEndOffset])

  const normalWeekCount = weekPreview.filter(w => w.type === 'normal').length

  const handleSave = async () => {
    if (!form.semester.trim() || !form.start_date || !form.end_date) {
      toast.error('Semester, start date, and end date are required')
      return
    }
    setSaving(true)
    try {
      const dup = cleanDates({
        course_id: cls.course_id,
        course_name: cls.course_name,
        required_hours: cls.required_hours,
        instructor: cls.instructor,
        instructor_email: cls.instructor_email || null,
        status: 'Active',
        tracking_type: 'None',   // tracker retired 2026-09
        requires_volunteer_hours: cls.requires_volunteer_hours || false,
        delivery: normalizeDelivery(cls.delivery),
        credits_lecture: cls.credits_lecture ?? null,
        credits_lab: cls.credits_lab ?? null,
        term_id: form.term_id || null,
        runs: form.runs || 'full',
        override_term_dates: !!form.override_term_dates,
        semester: form.semester.trim(),
        start_date: form.start_date,
        end_date: form.end_date,
        spring_break_start: form.spring_break_start,
        spring_break_end: form.spring_break_end,
        finals_start: form.finals_start,
        finals_end: form.finals_end,
      })
      await actions.addItem(dup)
      toast.success(`Class duplicated for ${form.semester.trim()}!`)
      onSaved()
    } catch (err) {
      toast.error(err.message || 'Failed to duplicate class')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="st-dup-title" className="bg-white rounded-2xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <div>
            <h3 id="st-dup-title" className="text-sm font-bold text-surface-900 flex items-center gap-2">
              <Copy size={14} className="text-violet-500" aria-hidden="true" /> Duplicate Class
            </h3>
            <p className="text-xs text-surface-500 mt-0.5">{cls.course_id} — {cls.course_name}</p>
          </div>
          <button type="button" onClick={onClose} className="text-surface-400 hover:text-surface-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" aria-label="Close">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 py-4 space-y-3 overflow-y-auto">
          <div className="bg-violet-50 border border-violet-200 rounded-lg px-3 py-2 text-xs text-violet-700 flex items-start gap-2">
            <AlertCircle size={14} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
            <span>This will create a copy of <strong>{cls.course_id}</strong> with new dates for the semester below. Enrollment will not be carried over.</span>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            <div>
              <label htmlFor="st-fld-new-semester-14" className="text-[10px] text-surface-500 font-medium">New Semester (term) *</label>
              {terms.length ? (
                <select id="st-fld-new-semester-14" value={form.term_id} onChange={e => setForm(f => applyTermDates({ ...f, term_id: e.target.value, semester: termById.get(e.target.value)?.name || '' }))} className="input text-sm">
                  <option value="">— pick a term —</option>
                  {sortTerms(terms).filter(t => t.status !== 'Archived' && t.name !== cls.semester).map(t => <option key={t.term_id} value={t.term_id}>{t.name}</option>)}
                </select>
              ) : (
                <input id="st-fld-new-semester-14" value={form.semester} onChange={e => setForm(f => ({ ...f, semester: e.target.value }))} className="input text-sm" placeholder="Fall 2026" />
              )}
            </div>
            <div>
              <label htmlFor="st-fld-dup-runs" className="text-[10px] text-surface-500 font-medium">Runs</label>
              <select id="st-fld-dup-runs" value={form.runs} onChange={e => setForm(f => applyTermDates({ ...f, runs: e.target.value }))} className="input text-sm">
                {Object.entries(RUNS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </div>
            {form.term_id && (
              <div className="flex items-end pb-1.5">
                <label className="flex items-center gap-2 cursor-pointer select-none min-h-[44px]">
                  <input type="checkbox" checked={!!form.override_term_dates}
                    onChange={e => setForm(f => e.target.checked ? { ...f, override_term_dates: true } : applyTermDates({ ...f, override_term_dates: false }))}
                    className="w-4 h-4 rounded border-surface-300 text-amber-600 focus:ring-amber-500" />
                  <span className="text-xs font-medium text-surface-700">Override term dates</span>
                </label>
              </div>
            )}
            <div>
              <label htmlFor="st-fld-start-date-15" className="text-[10px] text-surface-500 font-medium">Start Date *</label>
              <input id="st-fld-start-date-15" type="date" value={form.start_date} onChange={e => setForm(f => ({ ...f, start_date: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
            </div>
            <div>
              <label htmlFor="st-fld-end-date-16" className="text-[10px] text-surface-500 font-medium">End Date *</label>
              <input id="st-fld-end-date-16" type="date" value={form.end_date} onChange={e => setForm(f => ({ ...f, end_date: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
            </div>
          </div>

          <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
            <div>
              <label htmlFor="st-fld-spring-break-start-17" className="text-[10px] text-surface-500 font-medium">Spring Break Start</label>
              <input id="st-fld-spring-break-start-17" type="date" value={form.spring_break_start} onChange={e => setForm(f => ({ ...f, spring_break_start: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
            </div>
            <div>
              <label htmlFor="st-fld-spring-break-end-18" className="text-[10px] text-surface-500 font-medium">Spring Break End</label>
              <input id="st-fld-spring-break-end-18" type="date" value={form.spring_break_end} onChange={e => setForm(f => ({ ...f, spring_break_end: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
            </div>
            <div>
              <label htmlFor="st-fld-finals-start-19" className="text-[10px] text-surface-500 font-medium">Finals Start</label>
              <input id="st-fld-finals-start-19" type="date" value={form.finals_start} onChange={e => setForm(f => ({ ...f, finals_start: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
            </div>
            <div>
              <label htmlFor="st-fld-finals-end-20" className="text-[10px] text-surface-500 font-medium">Finals End</label>
              <input id="st-fld-finals-end-20" type="date" value={form.finals_end} onChange={e => setForm(f => ({ ...f, finals_end: e.target.value }))} disabled={!!termById.get(form.term_id) && !form.override_term_dates} className="input text-sm disabled:bg-surface-50 disabled:text-surface-500" />
            </div>
          </div>

          {weekPreview.length > 0 && (
            <div className="bg-white border border-surface-200 rounded-lg p-3">
              <div className="text-xs font-semibold text-surface-700 flex items-center gap-1.5 mb-2">
                <Calendar size={13} className="text-brand-500" aria-hidden="true" />
                Week Preview ({normalWeekCount} weeks)
              </div>
              <div className="flex flex-wrap gap-1.5">
                {weekPreview.map((w, i) => (
                  <div key={i} className={`text-center px-2 py-1.5 rounded-lg text-[10px] font-medium border min-w-[60px] ${
                    w.type === 'spring_break' ? 'bg-blue-50 border-blue-200 text-blue-700' :
                    w.type === 'finals' ? 'bg-red-50 border-red-200 text-red-700' :
                    'bg-emerald-50 border-emerald-200 text-emerald-700'
                  }`}>
                    <div className="font-bold">{w.num}</div>
                    <div className="opacity-75">{w.start}–{w.end}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-surface-100 flex gap-2">
          <button type="button" onClick={handleSave} disabled={saving}
            className="btn-primary text-sm gap-1.5 flex-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]">
            {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {saving ? 'Creating…' : 'Create Duplicate'}
          </button>
          <button type="button" onClick={onClose}
            className="px-4 py-2 rounded-lg bg-surface-100 text-surface-600 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]">
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// ENROLLMENT MODAL (preserved as-is)
// ═══════════════════════════════════════════════════════════════════════════════

function EnrollmentModal({ cls, onClose, onSaved }) {
  const dialogRef = useDialogA11y(true, onClose)
  const { setRoster, saving } = useEnrollmentActions()
  const [students, setStudents] = useState([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [enrolled, setEnrolled] = useState({})          // email → true (working copy)
  // Read-only history: archived students enrolled in THIS class. Archived does
  // not mean graduated — the reason (Graduated / Dropped/Withdrew / Other) is
  // shown per student when one was recorded, to instructors only.
  const [formerMembers, setFormerMembers] = useState([])
  const { profile: viewerProfile } = useAuth()
  const canSeeArchiveReasons = viewerProfile?.role === 'Instructor' || viewerProfile?.role === 'Super Admin'
  const { byUserId: archiveInfo } = useArchiveInfo(canSeeArchiveReasons)

  useEffect(() => {
    let cancelled = false
    async function load() {
      setLoading(true)
      try {
        const [active, roster] = await Promise.all([
          supabase.from('profiles')
            .select('id, first_name, last_name, email, role, time_clock_only, status')
            .in('role', ['Student', 'Work Study'])
            .in('status', ['Active', 'Archived'])
            .order('last_name'),
          supabase.from('class_enrollments').select('enrollment_id, student_email').eq('class_id', cls.class_id),
        ])
        if (cancelled) return
        const people = mustData(active, 'profiles.select') || []
        const rows = mustData(roster, 'class_enrollments.select') || []
        const enrolledEmails = new Set(rows.map(r => String(r.student_email).toLowerCase()))
        // Pick list: active students (time-clock-only staff excluded)
        setStudents(people.filter(s => s.status === 'Active' && s.time_clock_only !== 'Yes'))
        const map = {}
        people.forEach(s => { if (s.status === 'Active' && enrolledEmails.has(String(s.email || '').toLowerCase())) map[String(s.email).toLowerCase()] = true })
        setEnrolled(map)
        // Former members: archived students on this class's roster
        setFormerMembers(people.filter(s => s.status === 'Archived' && enrolledEmails.has(String(s.email || '').toLowerCase())))
      } catch (err) {
        if (!cancelled) console.error('Error loading students:', err)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    load()
    return () => { cancelled = true }
  }, [cls])

  const toggle = (email) => {
    const k = String(email).toLowerCase()
    setEnrolled(prev => {
      const next = { ...prev }
      if (next[k]) delete next[k]; else next[k] = true
      return next
    })
  }

  const handleSave = async () => {
    // Archived former members stay on the roster (history); only active students are managed here.
    const keep = [...Object.keys(enrolled), ...formerMembers.map(s => String(s.email).toLowerCase())]
    const labels = {}
    students.forEach(s => { labels[String(s.email).toLowerCase()] = `${s.first_name} ${s.last_name}`.trim() })
    const ok = await setRoster(cls, keep, labels)
    if (ok) { onSaved?.(); onClose() }
  }

  const enrolledCount = Object.keys(enrolled).length
  const filtered = search
    ? students.filter(s => `${s.first_name} ${s.last_name} ${s.email}`.toLowerCase().includes(search.toLowerCase()))
    : students

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="st-enroll-title" className="bg-white rounded-2xl w-full max-w-lg max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="px-5 py-4 border-b border-surface-100 flex items-center justify-between">
          <div>
            <h3 id="st-enroll-title" className="text-sm font-bold text-surface-900">Manage Enrollment</h3>
            <p className="text-xs text-surface-500">{cls.course_id} — {cls.course_name} · {cls.semester || "no semester"}</p>
          </div>
          <button type="button" onClick={onClose} className="text-surface-400 hover:text-surface-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]" aria-label="Close">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="px-5 py-3 space-y-2">
          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-surface-400" aria-hidden="true" />
            <input type="text" value={search} onChange={e => setSearch(e.target.value)}
              placeholder="Search students..." className="input pl-9 text-sm"
              aria-label="Search students" />
          </div>
          <div className="text-xs text-brand-600 font-medium bg-brand-50 px-3 py-1.5 rounded-lg">
            {enrolledCount} student{enrolledCount !== 1 ? 's' : ''} enrolled
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-2">
          {loading ? (
            <div className="text-center py-8 text-surface-400">Loading students...</div>
          ) : (
            <div className="space-y-1">
              {filtered.map(s => (
                <label key={s.id}
                  className={`flex items-center gap-3 p-2.5 rounded-lg cursor-pointer transition-colors min-h-[44px] ${
                    enrolled[String(s.email).toLowerCase()] ? 'bg-brand-50 border border-brand-200' : 'bg-surface-50 border border-transparent hover:bg-surface-100'
                  }`}>
                  <input type="checkbox" checked={!!enrolled[String(s.email).toLowerCase()]} onChange={() => toggle(s.email)} className="rounded" />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium text-surface-900">{s.first_name} {s.last_name}</div>
                    <div className="text-xs text-surface-500">{s.email}</div>
                  </div>
                  <span className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                    s.role === 'Work Study' ? 'bg-blue-100 text-blue-700' : 'bg-surface-100 text-surface-500'
                  }`}>{s.role}</span>
                </label>
              ))}

              {/* Read-only history of archived members. Not editable —
                  archived users can't be re-enrolled here; restore them from
                  Users first. Preserves "who was in this class". The icon and
                  label follow the recorded archive reason; with no reason
                  recorded the student is simply "Archived". */}
              {formerMembers.length > 0 && (
                <div className="mt-3 pt-3 border-t border-surface-100">
                  <div className="flex items-center gap-1.5 px-1 mb-1.5">
                    <History size={12} className="text-surface-500" aria-hidden="true" />
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-surface-500">
                      Former students ({formerMembers.length})
                    </span>
                  </div>
                  <ul className="space-y-1 list-none m-0 p-0">
                    {formerMembers.map(s => {
                      const reason = canSeeArchiveReasons ? (archiveInfo[s.id]?.reason || null) : null
                      const ReasonIcon = reason === 'Graduated' ? GraduationCap
                        : reason === 'Dropped/Withdrew' ? UserMinus
                        : reason === 'Other' ? HelpCircle
                        : Archive
                      return (
                      <li key={s.id} className="flex items-center gap-3 p-2.5 rounded-lg bg-surface-50/60">
                        <ReasonIcon size={14} className="text-surface-500 flex-shrink-0" aria-hidden="true" />
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-medium text-surface-700">{s.first_name} {s.last_name}</div>
                          <div className="text-xs text-surface-500">{s.email}</div>
                        </div>
                        <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-surface-100 text-surface-600">
                          {reason ? archiveReasonLabel(reason) : 'Archived'}
                        </span>
                      </li>
                      )
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-surface-100 flex gap-2">
          <button type="button" onClick={handleSave} disabled={saving}
            className="btn-primary text-sm gap-1.5 flex-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]">
            {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
            {saving ? 'Saving...' : 'Save Enrollment'}
          </button>
          <button type="button" onClick={onClose}
            className="px-4 py-2 rounded-lg bg-surface-100 text-surface-600 text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 min-h-[44px]">
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
