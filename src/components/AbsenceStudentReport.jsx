/**
 * RICT CMMS — Absence / Late Request: "By student" report (instructors)
 *
 * Shown inside the instructor panel of the Absence / Late Request page when
 * the "By student" view is picked. Two levels:
 *
 *   All students  — one sortable row per student who has a request in the
 *                   term: absences, hours missed, lab hours owed / overdue,
 *                   late submissions, work open / past due / not complete /
 *                   received, deductions, pending. Totals row at the bottom.
 *                   "Only students with open items" hides finished students.
 *   One student   — every request in three sections (Past due / missing,
 *                   Outstanding now, Closed) with the assignment, class,
 *                   original date, new due date, work outcome, lab time and
 *                   deduction. Reason / plan and instructor-only notes are
 *                   optional (tick boxes; notes are OFF by default).
 *
 * Output: Print (the view on screen, or one page per student), CSV, Excel
 * (all-students Excel carries two sheets: Summary and Requests).
 *
 * Read-only: all numbers come from src/lib/absenceStudentReport.js, which
 * derives them from the rows the page already loaded with the same
 * workDueState() / isArchived() the request cards use. No database reads or
 * writes happen here. Only requests filed in the CMMS are known — work that
 * is missing in D2L with no request is not listed.
 *
 * Accessibility (WCAG 2.1 AA / Section 508):
 *   - <caption>, scope="col" / scope="row", aria-sort on sortable headers
 *   - every control has a visible label; 44px targets; focus-visible rings
 *   - role="status" aria-live="polite" announces what is shown
 *   - focus moves to the report heading when a student is opened / closed
 *   - outcomes are written out in words (icon + text), never colour alone
 *   - column abbreviations are explained in a "What the columns mean" list
 *
 * File: src/components/AbsenceStudentReport.jsx
 */

import { useState, useMemo, useEffect, useRef, useId, useCallback } from 'react'
import toast from 'react-hot-toast'
import {
  Loader2, Inbox, Printer, Download, FileSpreadsheet, ArrowLeft, ArrowUp, ArrowDown,
  ArrowUpDown, AlertTriangle, CheckCircle2, Clock, Users, StickyNote, Info,
} from 'lucide-react'
import { makeupPastClassEnd, formatDueAt } from '@/hooks/useAbsenceRequests'
import {
  buildStudentReports, classOptionsFor, grandTotals, classKeyOf,
  summaryExportRows, requestExportRows, fmtHoursNum,
  workLabel, labLabel, whatLabel, originalDateLabel, submittedLabel,
  SUMMARY_COLUMNS, SECTION_META, SECTION_ORDER,
} from '@/lib/absenceStudentReport'

const FOCUS = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2'
const SELECT_CLS = `px-3 py-2 border border-surface-200 rounded-lg text-xs bg-white min-h-[44px] ${FOCUS}`
const BTN_CLS = `inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-surface-200 bg-white
  text-surface-700 hover:bg-surface-50 min-h-[44px] disabled:opacity-50 disabled:cursor-not-allowed ${FOCUS}`

// ─── Export helpers ───────────────────────────────────────────────────────────

function safeName(s) { return String(s || '').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '') }

/** Quote a CSV cell; text that a spreadsheet would run as a formula is made plain. */
function csvCell(v) {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') return String(v)
  let s = String(v)
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`
  return `"${s.replace(/"/g, '""')}"`
}

function downloadCSV(rows, filename) {
  try {
    const text = rows.map(r => r.map(csvCell).join(',')).join('\r\n')
    const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    toast.success('CSV file downloaded')
  } catch (err) {
    console.error('CSV export error:', err)
    toast.error('CSV export failed.')
  }
}

async function downloadXLSX(sheets, filename) {
  try {
    const XLSX = await import('xlsx')
    const wb = XLSX.utils.book_new()
    sheets.forEach(({ name, rows }) => {
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name)
    })
    XLSX.writeFile(wb, filename)
    toast.success('Excel file downloaded')
  } catch (err) {
    console.error('XLSX export error:', err)
    toast.error('Excel export failed.')
  }
}

function printedOn() {
  return new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })
}

// ─── Small pieces ─────────────────────────────────────────────────────────────

const SECTION_STYLE = {
  past_due:    { Icon: AlertTriangle, head: 'text-red-800',     chip: 'bg-red-100 text-red-800' },
  outstanding: { Icon: Clock,         head: 'text-amber-800',   chip: 'bg-amber-100 text-amber-800' },
  closed:      { Icon: CheckCircle2,  head: 'text-surface-700', chip: 'bg-surface-100 text-surface-700' },
}

function Stat({ label, value, flag = false }) {
  return (
    <div className={`rounded-lg border px-3 py-2 ${flag ? 'border-red-200 bg-red-50' : 'border-surface-200 bg-surface-50'}`}>
      <dt className="text-[11px] text-surface-600">{label}</dt>
      <dd className={`text-base font-semibold ${flag ? 'text-red-800' : 'text-surface-900'}`}>
        {flag && <AlertTriangle size={12} className="inline -mt-0.5 mr-1" aria-hidden="true" />}
        {value}
      </dd>
    </div>
  )
}

function hoursText(n) { return `${fmtHoursNum(n)} h` }

/** One student's full report. Used on screen and in the page-per-student print. */
function StudentDetail({ report, termLabel, classLabel, showReasons, includeNotes, notesByRequest, classEndFor, headingRef = null }) {
  const t = report.totals
  const stats = [
    { label: 'Absences', value: t.absences },
    { label: 'Lab hours missed', value: hoursText(t.hoursMissed) },
    { label: 'Lab hours owed', value: hoursText(t.labOwedHours) },
    { label: 'Lab hours overdue', value: hoursText(t.labOverdueHours), flag: t.labOverdueHours > 0 },
    { label: 'Late submissions', value: t.lateSubs },
    { label: 'Work still open', value: t.workOpen },
    { label: 'Work past due', value: t.pastDue, flag: t.pastDue > 0 },
    { label: 'Work not complete', value: t.notComplete, flag: t.notComplete > 0 },
    { label: 'Work received', value: t.receivedLate > 0 ? `${t.received} (${t.receivedLate} after due date)` : t.received },
    { label: '20% deductions', value: t.deductions },
    { label: 'Deductions waived', value: t.waived },
    { label: 'Pending review', value: t.pending },
  ]

  return (
    <div className="space-y-4">
      <div>
        <h3 ref={headingRef} tabIndex={-1} className="text-base font-semibold text-surface-900 focus:outline-none">
          {report.name}
        </h3>
        <p className="text-xs text-surface-500">
          {report.email}{report.email ? ' · ' : ''}{termLabel} · {classLabel} · {t.requests} request{t.requests === 1 ? '' : 's'}
          {t.rejected > 0 ? ` (${t.rejected} rejected)` : ''}
        </p>
      </div>

      <dl className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 asr-stats">
        {stats.map(s => <Stat key={s.label} {...s} />)}
      </dl>

      {SECTION_ORDER.map(key => {
        const items = report.sections[key]
        const meta = SECTION_META[key]
        const { Icon, head, chip } = SECTION_STYLE[key]
        return (
          <section key={key} className="asr-section">
            <h4 className={`flex items-center gap-1.5 text-sm font-semibold ${head}`}>
              <Icon size={14} aria-hidden="true" />
              {meta.label}
              <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${chip}`}>
                {items.length}
              </span>
            </h4>
            <p className="text-[11px] text-surface-500 mb-1.5">{meta.help}</p>
            {items.length === 0 ? (
              <p className="text-xs text-surface-500 border border-dashed border-surface-200 rounded-lg px-3 py-2">
                {key === 'closed' ? 'Nothing closed yet.' : 'Nothing here.'}
              </p>
            ) : (
              <div className="overflow-x-auto border border-surface-200 rounded-lg">
                <table className="w-full text-xs">
                  <caption className="sr-only">{meta.label} — {report.name}</caption>
                  <thead className="bg-surface-50 text-surface-600">
                    <tr>
                      <th scope="col" className="text-left font-semibold px-2 py-2">Assignment / absence</th>
                      <th scope="col" className="text-left font-semibold px-2 py-2">Class</th>
                      <th scope="col" className="text-left font-semibold px-2 py-2">Original date</th>
                      <th scope="col" className="text-left font-semibold px-2 py-2">New due date</th>
                      <th scope="col" className="text-left font-semibold px-2 py-2">Work</th>
                      <th scope="col" className="text-left font-semibold px-2 py-2">Lab time</th>
                      <th scope="col" className="text-left font-semibold px-2 py-2">Deduction</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map(it => {
                      const r = it.req
                      const notes = includeNotes ? (notesByRequest?.[r.request_id] || []) : []
                      const cantMakeUp = (it.lab === 'owed' || it.lab === 'overdue') &&
                        makeupPastClassEnd(r.week_start, classEndFor ? classEndFor(r) : null)
                      const decision = r.status === 'Rejected' ? r.rejection_reason : r.review_notes
                      const hasExtra = (showReasons && (r.reason || r.makeup_plan || decision)) || notes.length > 0
                      const flagWork = it.work === 'past_due' || it.work === 'not_complete'
                      const flagLab = it.lab === 'overdue'
                      return [
                        <tr key={r.request_id} className="border-t border-surface-100 align-top">
                          <th scope="row" className="text-left font-medium text-surface-900 px-2 py-2">
                            {whatLabel(it)}
                            <span className="block font-normal text-[11px] text-surface-500">
                              {it.late ? 'Late submission' : 'Absence'} · {r.request_id}
                              {it.late && submittedLabel(it) ? ` · ${submittedLabel(it)}` : ''}
                            </span>
                          </th>
                          <td className="px-2 py-2 text-surface-700">{classKeyOf(r) || '—'}</td>
                          <td className="px-2 py-2 text-surface-700">
                            {originalDateLabel(it) || '—'}
                            {it.late && <span className="block text-[11px] text-surface-500">was due</span>}
                          </td>
                          <td className="px-2 py-2 text-surface-700">
                            {r.status === 'Approved' && r.new_due_at ? formatDueAt(r.new_due_at) : '—'}
                          </td>
                          <td className={`px-2 py-2 ${flagWork ? 'text-red-800 font-semibold' : 'text-surface-700'}`}>
                            {flagWork && <AlertTriangle size={11} className="inline -mt-0.5 mr-1" aria-hidden="true" />}
                            {workLabel(it)}
                          </td>
                          <td className={`px-2 py-2 ${flagLab ? 'text-red-800 font-semibold' : 'text-surface-700'}`}>
                            {flagLab && <AlertTriangle size={11} className="inline -mt-0.5 mr-1" aria-hidden="true" />}
                            {labLabel(it)}
                            {cantMakeUp && (
                              <span className="block font-normal text-[11px] text-amber-800">
                                Class has ended — these hours can't be made up.
                              </span>
                            )}
                          </td>
                          <td className="px-2 py-2 text-surface-700">
                            {r.status === 'Approved' ? (r.deduction_status || '—') : '—'}
                          </td>
                        </tr>,
                        hasExtra ? (
                          <tr key={`${r.request_id}-x`} className="bg-surface-50/60">
                            <td colSpan={7} className="px-2 pb-2 pt-0 text-[11px] text-surface-600">
                              {showReasons && r.reason && (
                                <p><span className="font-semibold">{it.late ? 'Why late: ' : 'Reason: '}</span>{r.reason}</p>
                              )}
                              {showReasons && r.makeup_plan && (
                                <p><span className="font-semibold">{it.late ? 'Plan: ' : 'Make-up plan: '}</span>{r.makeup_plan}</p>
                              )}
                              {showReasons && decision && (
                                <p>
                                  <span className="font-semibold">{r.status === 'Rejected' ? 'Rejected: ' : 'Instructor notes to student: '}</span>
                                  {decision}
                                </p>
                              )}
                              {notes.map(n => (
                                <p key={n.note_id} className="whitespace-pre-wrap">
                                  <StickyNote size={10} className="inline -mt-0.5 mr-1 text-amber-700" aria-hidden="true" />
                                  <span className="font-semibold">Instructor-only note ({n.created_by || 'Instructor'}): </span>
                                  {n.note}
                                </p>
                              ))}
                            </td>
                          </tr>
                        ) : null,
                      ]
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * @param {object}   props
 * @param {object[]} props.requests          absence_requests rows (all terms)
 * @param {boolean}  props.loading
 * @param {string}   props.semester          'Fall 2026' | 'All' (shared with the Requests view)
 * @param {string[]} props.semesterOptions
 * @param {function} props.onSemesterChange
 * @param {string}   props.student           '' (all students) or a lower-cased e-mail
 * @param {function} props.onStudentChange
 * @param {object}   props.notesByRequest    instructor-only notes keyed by request_id
 * @param {function} props.classEndFor       (request) → class end date | null
 * @param {number}   props.focusKey          bump to move focus to the report heading
 */
export default function AbsenceStudentReport({
  requests, loading, semester, semesterOptions, onSemesterChange,
  student, onStudentChange, notesByRequest = {}, classEndFor = null, focusKey = 0,
}) {
  const uid = useId()
  const [classKey, setClassKey] = useState('All')
  const [openOnly, setOpenOnly] = useState(false)
  const [showReasons, setShowReasons] = useState(true)
  const [includeNotes, setIncludeNotes] = useState(false)
  const [sortKey, setSortKey] = useState('name')
  const [sortDir, setSortDir] = useState('asc')
  const [printAll, setPrintAll] = useState(false)
  const headingRef = useRef(null)
  const mountedOnce = useRef(false)

  const classOptions = useMemo(() => classOptionsFor(requests, semester), [requests, semester])
  // A class that has no requests in the newly picked term can't stay selected.
  useEffect(() => {
    if (classKey !== 'All' && !classOptions.includes(classKey)) setClassKey('All')
  }, [classOptions, classKey])

  const reports = useMemo(
    () => buildStudentReports(requests, { semester, classKey }),
    [requests, semester, classKey]
  )

  // Names for every student with any request, so a picked student still has a
  // label when the term / class filter leaves them with nothing.
  const nameByKey = useMemo(() => {
    const m = {}
    for (const r of requests || []) {
      const k = String(r.user_email || '').toLowerCase()
      if (k && !m[k]) m[k] = r.user_name || r.user_email
    }
    return m
  }, [requests])

  const selected = student ? reports.find(s => s.key === student) || null : null
  const termLabel = semester === 'All' ? 'All semesters' : semester
  const classLabel = classKey === 'All' ? 'All classes' : classKey

  const visible = useMemo(() => {
    const list = openOnly ? reports.filter(s => s.totals.openItems > 0) : reports
    if (sortKey === 'name') return sortDir === 'asc' ? list : [...list].reverse()
    const dir = sortDir === 'asc' ? 1 : -1
    return [...list].sort((a, b) => ((a.totals[sortKey] || 0) - (b.totals[sortKey] || 0)) * dir)
  }, [reports, openOnly, sortKey, sortDir])
  const totals = useMemo(() => grandTotals(visible), [visible])

  const toggleSort = useCallback((key) => {
    if (sortKey === key) setSortDir(d => (d === 'asc' ? 'desc' : 'asc'))
    else { setSortKey(key); setSortDir(key === 'name' ? 'asc' : 'desc') }
  }, [sortKey])

  // Move focus to the heading when a student is opened / closed (not on the
  // first render unless the page asked for it by bumping focusKey).
  useEffect(() => {
    if (!mountedOnce.current) {
      mountedOnce.current = true
      if (!focusKey) return
    }
    headingRef.current?.focus()
  }, [student, focusKey])

  // Page-per-student print: render every student's detail, print, put it back.
  useEffect(() => {
    if (!printAll) return undefined
    const timer = setTimeout(() => { window.print(); setPrintAll(false) }, 200)
    return () => clearTimeout(timer)
  }, [printAll])

  // ── Exports ────────────────────────────────────────────────────────────────
  const baseName = `Absence_Late_Report_${safeName(termLabel)}${classKey !== 'All' ? `_${safeName(classKey)}` : ''}`
  const exportOpts = { notesByRequest, includeNotes }

  const handleCSV = () => {
    if (student) {
      if (!selected) return
      downloadCSV(requestExportRows([selected], exportOpts), `${baseName}_${safeName(selected.name)}.csv`)
    } else {
      downloadCSV(summaryExportRows(visible), `${baseName}.csv`)
    }
  }
  const handleXLSX = () => {
    if (student) {
      if (!selected) return
      downloadXLSX([{ name: 'Requests', rows: requestExportRows([selected], exportOpts) }], `${baseName}_${safeName(selected.name)}.xlsx`)
    } else {
      downloadXLSX([
        { name: 'Summary', rows: summaryExportRows(visible) },
        { name: 'Requests', rows: requestExportRows(visible, exportOpts) },
      ], `${baseName}.xlsx`)
    }
  }

  const nothingToExport = student ? !selected : visible.length === 0
  const statusText = loading
    ? 'Loading report'
    : student
      ? (selected
        ? `Report for ${selected.name}: ${selected.totals.requests} request${selected.totals.requests === 1 ? '' : 's'}, ${selected.totals.missingItems} past due or missing, ${selected.totals.openItems - selected.totals.missingItems} outstanding`
        : `No requests for ${nameByKey[student] || 'this student'} in ${termLabel}, ${classLabel}`)
      : `${visible.length} student${visible.length === 1 ? '' : 's'} shown for ${termLabel}, ${classLabel}`

  const detailProps = { termLabel, classLabel, showReasons, includeNotes, notesByRequest, classEndFor }

  return (
    <div className="asr-root">
      {/* ── Controls (never printed) ── */}
      <div className="px-5 py-4 border-b border-surface-100 space-y-3 no-print">
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor={`${uid}-sem`} className="block text-[11px] font-medium text-surface-600 mb-0.5">Semester</label>
            <select id={`${uid}-sem`} value={semester} onChange={e => onSemesterChange(e.target.value)} className={SELECT_CLS}>
              {semesterOptions.map(s => <option key={s} value={s}>{s}</option>)}
              <option value="All">All Semesters</option>
            </select>
          </div>
          <div>
            <label htmlFor={`${uid}-class`} className="block text-[11px] font-medium text-surface-600 mb-0.5">Class</label>
            <select id={`${uid}-class`} value={classKey} onChange={e => setClassKey(e.target.value)} className={SELECT_CLS}>
              <option value="All">All Classes</option>
              {classOptions.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </div>
          <div className="min-w-[200px] flex-1 max-w-xs">
            <label htmlFor={`${uid}-student`} className="block text-[11px] font-medium text-surface-600 mb-0.5">Student</label>
            <select id={`${uid}-student`} value={student} onChange={e => onStudentChange(e.target.value)} className={`${SELECT_CLS} w-full`}>
              <option value="">All students (summary)</option>
              {student && !selected && <option value={student}>{nameByKey[student] || student}</option>}
              {reports.map(s => <option key={s.key} value={s.key}>{s.name}</option>)}
            </select>
          </div>
          <div className="flex flex-wrap gap-2 ml-auto">
            <button type="button" className={BTN_CLS} disabled={nothingToExport || loading} onClick={() => window.print()}>
              <Printer size={14} aria-hidden="true" /> Print
            </button>
            {!student && (
              <button type="button" className={BTN_CLS} disabled={nothingToExport || loading} onClick={() => setPrintAll(true)}>
                <Users size={14} aria-hidden="true" /> Print a page per student
              </button>
            )}
            <button type="button" className={BTN_CLS} disabled={nothingToExport || loading} onClick={handleCSV}>
              <Download size={14} aria-hidden="true" /> CSV
            </button>
            <button type="button" className={BTN_CLS} disabled={nothingToExport || loading} onClick={handleXLSX}>
              <FileSpreadsheet size={14} aria-hidden="true" /> Excel
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-x-5 gap-y-1">
          {!student && (
            <label className={`inline-flex items-center gap-2 text-xs text-surface-700 min-h-[44px] cursor-pointer`}>
              <input type="checkbox" checked={openOnly} onChange={e => setOpenOnly(e.target.checked)}
                className={`h-4 w-4 rounded border-surface-300 text-brand-600 ${FOCUS}`} />
              Only students with open items
            </label>
          )}
          <label className="inline-flex items-center gap-2 text-xs text-surface-700 min-h-[44px] cursor-pointer">
            <input type="checkbox" checked={showReasons} onChange={e => setShowReasons(e.target.checked)}
              className={`h-4 w-4 rounded border-surface-300 text-brand-600 ${FOCUS}`} />
            Show reason and plan
          </label>
          <label className="inline-flex items-center gap-2 text-xs text-surface-700 min-h-[44px] cursor-pointer">
            <input type="checkbox" checked={includeNotes} onChange={e => setIncludeNotes(e.target.checked)}
              aria-describedby={`${uid}-notes-help`}
              className={`h-4 w-4 rounded border-surface-300 text-brand-600 ${FOCUS}`} />
            Include instructor-only notes
          </label>
        </div>
        <p id={`${uid}-notes-help`} className="flex items-start gap-1.5 text-[11px] text-surface-500">
          <Info size={12} className="flex-shrink-0 mt-px" aria-hidden="true" />
          <span>
            Lists requests filed in the CMMS only — work missing in D2L with no request is not shown.
            Instructor-only notes stay off printouts and exports unless ticked; students never see them in the CMMS.
          </span>
        </p>
        <p role="status" aria-live="polite" className="sr-only">{statusText}</p>
      </div>

      {/* ── Print header ── */}
      <div className="print-only px-5 pt-2">
        <p className="text-sm font-semibold">Absence &amp; Late Request report — {termLabel} — {classLabel}</p>
        <p className="text-[11px]">Printed {printedOn()} · requests filed in the RICT CMMS only</p>
      </div>

      {/* ── Body ── */}
      {loading ? (
        <div className="p-12 flex items-center justify-center gap-2 text-surface-400 text-sm">
          <Loader2 size={16} className="animate-spin" aria-hidden="true" /> Loading report…
        </div>
      ) : student ? (
        <div className="px-5 py-4 space-y-3">
          <button type="button" className={`${BTN_CLS} no-print`} onClick={() => onStudentChange('')}>
            <ArrowLeft size={14} aria-hidden="true" /> All students
          </button>
          {selected ? (
            <StudentDetail report={selected} headingRef={headingRef} {...detailProps} />
          ) : (
            <div className="p-8 text-center">
              <h3 ref={headingRef} tabIndex={-1} className="text-sm font-medium text-surface-700 focus:outline-none">
                No requests for {nameByKey[student] || 'this student'}
              </h3>
              <p className="text-xs text-surface-500 mt-1">Nothing filed in {termLabel} ({classLabel}). Try another semester or class.</p>
            </div>
          )}
        </div>
      ) : (
        <div className={`px-5 py-4 space-y-3 ${printAll ? 'no-print' : ''}`}>
          <h3 ref={headingRef} tabIndex={-1} className="text-base font-semibold text-surface-900 focus:outline-none">
            All students — {termLabel}
          </h3>
          {visible.length === 0 ? (
            <div className="p-8 text-center">
              <div className="w-12 h-12 rounded-full bg-green-100 flex items-center justify-center mx-auto mb-3">
                <Inbox size={20} className="text-green-600" aria-hidden="true" />
              </div>
              <p className="text-sm font-medium text-surface-700">
                {reports.length === 0 ? 'No requests filed' : 'No students with open items'}
              </p>
              <p className="text-xs text-surface-500 mt-1">
                {reports.length === 0
                  ? `Nothing filed in ${termLabel} (${classLabel}).`
                  : `All ${reports.length} student${reports.length === 1 ? '' : 's'} with requests are finished — untick "Only students with open items" to see them.`}
              </p>
            </div>
          ) : (
            <>
              <div className="overflow-x-auto border border-surface-200 rounded-lg">
                <table className="w-full text-xs">
                  <caption className="sr-only">
                    Absence and late request totals by student, {termLabel}, {classLabel}. Pick a student's name for their full report.
                  </caption>
                  <thead className="bg-surface-50 text-surface-600">
                    <tr>
                      {[{ key: 'name', label: 'Student' }, ...SUMMARY_COLUMNS].map(c => {
                        const active = sortKey === c.key
                        const Icon = active ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown
                        return (
                          <th key={c.key} scope="col" aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}
                            className="font-semibold p-0">
                            <button type="button" onClick={() => toggleSort(c.key)} title={c.full || undefined}
                              className={`w-full min-h-[44px] px-2 inline-flex items-center gap-1 hover:text-surface-900
                                ${c.key === 'name' ? 'justify-start text-left' : 'justify-center text-center'} ${FOCUS}`}>
                              {c.label}
                              <Icon size={11} className="flex-shrink-0 no-print" aria-hidden="true" />
                              <span className="sr-only">{active ? `, sorted ${sortDir === 'asc' ? 'ascending' : 'descending'}` : ', sortable'}</span>
                            </button>
                          </th>
                        )
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map(s => (
                      <tr key={s.key} className="border-t border-surface-100 hover:bg-surface-50">
                        <th scope="row" className="text-left font-medium p-0">
                          <button type="button" onClick={() => onStudentChange(s.key)}
                            className={`w-full min-h-[44px] px-2 text-left text-brand-700 hover:underline ${FOCUS}`}>
                            {s.name}
                            <span className="sr-only"> — open full report</span>
                          </button>
                        </th>
                        {SUMMARY_COLUMNS.map(c => {
                          const v = s.totals[c.key] || 0
                          const flagged = c.flag && v > 0
                          return (
                            <td key={c.key} className={`px-2 py-1 text-center tabular-nums ${
                              flagged ? 'text-red-800 font-semibold' : v === 0 ? 'text-surface-400' : 'text-surface-800'}`}>
                              {flagged && <AlertTriangle size={11} className="inline -mt-0.5 mr-0.5" aria-hidden="true" />}
                              {c.hours ? fmtHoursNum(v) : v}
                            </td>
                          )
                        })}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-surface-50 border-t-2 border-surface-200 font-semibold text-surface-800">
                    <tr>
                      <th scope="row" className="text-left px-2 py-2">
                        Total ({visible.length} student{visible.length === 1 ? '' : 's'})
                      </th>
                      {SUMMARY_COLUMNS.map(c => (
                        <td key={c.key} className="px-2 py-2 text-center tabular-nums">
                          {c.hours ? fmtHoursNum(totals[c.key] || 0) : (totals[c.key] || 0)}
                        </td>
                      ))}
                    </tr>
                  </tfoot>
                </table>
              </div>
              <details className="text-xs text-surface-600 no-print">
                <summary className={`inline-flex items-center min-h-[44px] cursor-pointer font-medium text-surface-700 rounded ${FOCUS}`}>
                  What the columns mean
                </summary>
                <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-1 pb-2">
                  {SUMMARY_COLUMNS.map(c => (
                    <div key={c.key} className="flex gap-1.5">
                      <dt className="font-semibold whitespace-nowrap">{c.label}:</dt>
                      <dd>{c.full}</dd>
                    </div>
                  ))}
                </dl>
              </details>
            </>
          )}
        </div>
      )}

      {/* ── Page-per-student print (only rendered while printing) ── */}
      {printAll && !student && (
        <div className="print-only px-5">
          {visible.map(s => (
            <div key={s.key} className="asr-print-page">
              <StudentDetail report={s} {...detailProps} />
            </div>
          ))}
        </div>
      )}

      <style>{`
        .asr-root .print-only { display: none; }
        @media print {
          body * { visibility: hidden; }
          .asr-root, .asr-root * { visibility: visible; }
          .asr-root { position: absolute; left: 0; top: 0; width: 100%; background: #fff; }
          .asr-root .no-print { display: none !important; }
          .asr-root .print-only { display: block !important; }
          .asr-root .overflow-x-auto { overflow: visible !important; }
          .asr-root table { font-size: 10px; }
          .asr-root th, .asr-root td { padding: 2px 4px; }
          .asr-root thead button { min-height: 0 !important; }
          .asr-root tbody button { min-height: 0 !important; color: #000 !important; }
          .asr-root tr, .asr-root .asr-stats > div { break-inside: avoid; }
          .asr-root .asr-section h4 { break-after: avoid; }
          .asr-root .asr-print-page { break-after: page; padding-top: 8px; }
          .asr-root .asr-print-page:last-child { break-after: auto; }
        }
      `}</style>
    </div>
  )
}
