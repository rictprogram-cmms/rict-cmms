/**
 * RichTextEditor.jsx
 *
 * A small formatted-text box: bold, italic, underline, a larger text size,
 * headings, bulleted / numbered lists and links — and it keeps that formatting
 * when text is pasted in from Word, Google Docs or an email.
 *
 * It deliberately offers nothing else. Everything typed or pasted is passed
 * through src/lib/richText.js, which keeps only that short list and throws
 * the rest away (colours, fonts, tables, images, scripts). The value handed to
 * onChange is therefore always clean, and always something the syllabus's
 * Word export knows how to reproduce.
 *
 * Usage
 *   <h3 id="notes-label">Special notes</h3>
 *   <RichTextEditor value={html} onChange={setHtml} labelledBy="notes-label" />
 *
 * Props
 *   value        clean HTML string ('' for empty)
 *   onChange     (html) => void — called with clean HTML ('' when emptied)
 *   id           optional id for the editing area
 *   labelledBy   id of the visible label element (preferred), or
 *   ariaLabel    a label string when there is no visible label
 *   describedBy  id(s) of extra hint text to read after the label
 *   placeholder  grey prompt shown while empty
 *   minHeight    px, default 160
 *
 * Accessibility (WCAG 2.1 AA / Section 508)
 *   - The editing area is a labelled multi-line textbox; Tab is NOT captured,
 *     so keyboard users are never trapped in it (2.1.2).
 *   - Every control is a real button / select with a text name, a visible
 *     focus ring and a 44px target; toggles report aria-pressed.
 *   - Standard shortcuts work: Ctrl+B / Ctrl+I / Ctrl+U, and Ctrl+K for a link.
 *   - Paste results and link errors are announced through live regions.
 *   - No colour controls — colour contrast of the output is fixed by the
 *     document's own stylesheet.
 *
 * Used by: SyllabusWizard.jsx (Dates step — special notes section)
 * File: src/components/RichTextEditor.jsx
 */
import React, { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  Bold, Italic, Underline, List, ListOrdered, Link as LinkIcon, Unlink, RemoveFormatting,
} from 'lucide-react'
import {
  sanitizeRichHtml, htmlToBlocks, textToBlocks, blocksToHtml, runsToHtml, normalizeLinkInput,
} from '@/lib/richText'

// Sizes are set in px on purpose. When text is pasted the browser sometimes
// writes the computed size onto the pasted spans; richText.js reads 18px as
// "large" (13.5pt) and 14px as normal (10.5pt), so both survive the round trip.
const EDITOR_CSS = `
.rt-editor { font-size: 14px; line-height: 1.5; color: #111827; overflow-wrap: anywhere; }
.rt-editor p, .rt-editor div { margin: 0 0 6px; }
.rt-editor h1, .rt-editor h2, .rt-editor h3, .rt-editor h4, .rt-editor h5, .rt-editor h6 {
  font-size: 18px; font-weight: 700; color: #1a3a5c; margin: 8px 0 4px; }
.rt-editor .rt-large, .rt-editor big,
.rt-editor font[size="4"], .rt-editor font[size="5"], .rt-editor font[size="6"], .rt-editor font[size="7"] { font-size: 18px; }
.rt-editor font[size="1"], .rt-editor font[size="2"], .rt-editor font[size="3"] { font-size: 14px; }
.rt-editor ul { list-style: disc; margin: 0 0 6px 24px; padding: 0; }
.rt-editor ol { list-style: decimal; margin: 0 0 6px 24px; padding: 0; }
.rt-editor li { margin: 0 0 2px; }
.rt-editor a { color: #1155cc; text-decoration: underline; }
.rt-editor b, .rt-editor strong { font-weight: 700; }
.rt-editor[data-empty="true"]::before {
  content: attr(data-placeholder); color: #6b7280; float: left; height: 0; pointer-events: none; }
`

// Inside the editing area "large text" is held as <font size="5">, not as the
// <span class="rt-large"> that is stored and printed. The browser's own
// size / clear-formatting commands understand <font> natively and split, merge
// and remove it correctly; they do not reliably undo a class on a span. The
// stored format only ever uses <span> for large text, so the swap is exact,
// and richText.js reads <font size="5"> back as large on the way out.
const toEditorHtml = (clean) =>
  String(clean || '').replace(/<span class="rt-large">/g, '<font size="5">').replace(/<\/span>/g, '</font>')

const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function ToolButton({ label, shortcut, pressed, onClick, children }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={shortcut ? `${label} (${shortcut})` : label}
      // Keep the text selection where it is when the button is clicked.
      onMouseDown={e => e.preventDefault()}
      onClick={onClick}
      className={`inline-flex items-center justify-center min-w-[44px] min-h-[44px] rounded-lg border text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 ${
        pressed
          ? 'bg-brand-50 border-brand-400 text-brand-700'
          : 'bg-white border-surface-200 text-surface-700 hover:bg-surface-50'
      }`}
    >
      {children}
    </button>
  )
}

// Toolbar state with nothing switched on.
const NO_FMT = { bold: false, italic: false, underline: false, ul: false, ol: false, size: 'normal', link: false }

export default function RichTextEditor({
  value, onChange, id, labelledBy, ariaLabel, describedBy,
  placeholder = '', minHeight = 160,
}) {
  const uid = useId()
  const wrapRef = useRef(null)
  const edRef = useRef(null)
  const linkInputRef = useRef(null)
  const savedRange = useRef(null)     // last selection inside the editing area
  const lastEmitted = useRef(null)    // last value we sent up — skips echo re-renders
  const [fmt, setFmt] = useState(NO_FMT)
  const [empty, setEmpty] = useState(true)
  const [linkOpen, setLinkOpen] = useState(false)
  const [linkUrl, setLinkUrl] = useState('')
  const [linkErr, setLinkErr] = useState('')
  const [announce, setAnnounce] = useState('')

  // ── Value in: only touch the DOM when the value changed from OUTSIDE ───────
  // (loading a saved syllabus, switching course, "Remove section"). Rewriting
  // the DOM on our own keystrokes would throw the caret to the start.
  useEffect(() => {
    const el = edRef.current
    if (!el) return
    const incoming = value || ''
    if (incoming === lastEmitted.current) return
    const clean = sanitizeRichHtml(incoming)
    el.innerHTML = toEditorHtml(clean)
    lastEmitted.current = incoming
    savedRange.current = null
    setEmpty(!clean)
    // New content from outside: the old caret position means nothing now.
    if (document.activeElement !== el) setFmt(NO_FMT)
  }, [value])

  // ── Value out ──────────────────────────────────────────────────────────────
  const emit = useCallback(() => {
    const el = edRef.current
    if (!el) return
    const clean = sanitizeRichHtml(el.innerHTML)
    setEmpty(!clean)
    if (clean === lastEmitted.current) return
    lastEmitted.current = clean
    if (onChange) onChange(clean)
  }, [onChange])

  // ── Toolbar state follows the caret ────────────────────────────────────────
  const elementAtCaret = () => {
    const el = edRef.current
    const sel = document.getSelection()
    if (!el || !sel || sel.rangeCount === 0) return null
    const node = sel.anchorNode
    const at = node && (node.nodeType === 1 ? node : node.parentElement)
    return at && el.contains(at) ? at : null
  }

  const refreshFmt = useCallback(() => {
    const el = edRef.current
    const at = elementAtCaret()
    if (!el || !at) return
    const q = (cmd) => { try { return document.queryCommandState(cmd) } catch { return false } }
    const within = (sel) => { const m = at.closest(sel); return m && el.contains(m) && m !== el ? m : null }
    let size = 'normal'
    if (within('h1,h2,h3,h4,h5,h6')) size = 'heading'
    else {
      const s = within('.rt-large, big, font[size]')
      if (s) size = s.tagName === 'FONT' ? (parseInt(s.getAttribute('size'), 10) >= 4 ? 'large' : 'normal') : 'large'
    }
    setFmt({
      bold: q('bold'), italic: q('italic'), underline: q('underline'),
      ul: q('insertUnorderedList'), ol: q('insertOrderedList'),
      size, link: !!within('a'),
    })
  }, [])

  useEffect(() => {
    const onSel = () => {
      const el = edRef.current
      const sel = document.getSelection()
      if (!el || !sel || sel.rangeCount === 0) return
      const range = sel.getRangeAt(0)
      if (!el.contains(range.commonAncestorContainer)) return
      savedRange.current = range.cloneRange()
      refreshFmt()
    }
    document.addEventListener('selectionchange', onSel)
    return () => document.removeEventListener('selectionchange', onSel)
  }, [refreshFmt])

  // Remember the selection right now. "selectionchange" is delivered a moment
  // late, so anything that is about to move focus away (the link box, Tab to
  // the toolbar) calls this first rather than trusting the last event.
  const captureSelection = useCallback(() => {
    const el = edRef.current
    const sel = document.getSelection()
    if (!el || !sel || sel.rangeCount === 0) return false
    const range = sel.getRangeAt(0)
    if (!el.contains(range.commonAncestorContainer)) return false
    savedRange.current = range.cloneRange()
    return true
  }, [])

  // Put focus and the remembered selection back in the editing area. Needed
  // when a control is used from the keyboard, or after the size / link boxes
  // have held focus.
  const focusEditor = useCallback(() => {
    const el = edRef.current
    if (!el) return
    // Already typing in it (a toolbar button was clicked with the mouse, which
    // never takes focus): the live selection is the truth — leave it alone.
    if (document.activeElement === el && captureSelection()) return
    el.focus()
    const sel = document.getSelection()
    if (!sel) return
    const saved = savedRange.current
    sel.removeAllRanges()
    if (saved && el.contains(saved.commonAncestorContainer)) sel.addRange(saved)
    else {
      const range = document.createRange()
      range.selectNodeContents(el)
      range.collapse(false)
      sel.addRange(range)
    }
  }, [captureSelection])

  const exec = (cmd, val = null) => {
    try { document.execCommand('styleWithCSS', false, false) } catch { /* not supported — fine */ }
    try { document.execCommand(cmd, false, val) } catch { /* ignore */ }
  }

  const run = (cmd, val = null) => {
    focusEditor()
    exec(cmd, val)
    emit()
    refreshFmt()
  }

  // Paragraph ⇄ heading for every top-level block the selection touches.
  // Done by hand rather than with the browser's "formatBlock" command, which
  // reorders content when a selection spans a list as well as paragraphs.
  // Lists are left alone. Returns 'changed', 'none' (nothing to convert) or
  // 'bare' (the text is not inside any block yet — a brand-new first line).
  const retagBlocks = (toHeading) => {
    const el = edRef.current
    const sel = document.getSelection()
    if (!el || !sel || sel.rangeCount === 0) return 'none'
    const range = sel.getRangeAt(0)
    const touched = Array.from(el.children).filter(ch => range.intersectsNode(ch))
    if (!touched.length) return 'bare'
    // Moving nodes collapses a live selection, so remember it and put it back.
    let { startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = range
    let changed = false
    for (const node of touched) {
      const isHeading = /^H[1-6]$/.test(node.tagName)
      const convert = toHeading
        ? (node.tagName === 'P' || node.tagName === 'DIV' || (isHeading && node.tagName !== 'H3'))
        : isHeading
      if (!convert) continue
      const next = document.createElement(toHeading ? 'h3' : 'p')
      while (node.firstChild) next.appendChild(node.firstChild)
      node.replaceWith(next)
      if (sc === node) sc = next
      if (ec === node) ec = next
      changed = true
    }
    if (changed) {
      try {
        const restored = document.createRange()
        restored.setStart(sc, so)
        restored.setEnd(ec, eo)
        sel.removeAllRanges()
        sel.addRange(restored)
        savedRange.current = restored.cloneRange()
      } catch { /* selection could not be restored — the text is still right */ }
    }
    return changed ? 'changed' : 'none'
  }

  const setSize = (next) => {
    focusEditor()
    if (next === 'heading') {
      const result = retagBlocks(true)
      if (result === 'bare') exec('formatBlock', '<h3>')
      else if (result === 'none' && fmt.size !== 'heading') setAnnounce('A heading cannot be used inside a list. Put the heading on its own line above the list.')
    } else {
      retagBlocks(false)
      exec('fontSize', next === 'large' ? '5' : '3')
    }
    emit()
    refreshFmt()
  }

  // Character formatting only (bold, italic, underline, large). Headings and
  // lists are structure, not formatting — change those with their own controls.
  const clearFormatting = () => {
    focusEditor()
    exec('removeFormat')
    emit()
    refreshFmt()
  }

  // ── Paste: keep the formatting we support, drop everything else ────────────
  const onPaste = (e) => {
    const cd = e.clipboardData
    if (!cd) return
    e.preventDefault()
    const html = cd.getData('text/html')
    const text = cd.getData('text/plain')
    let blocks = html ? htmlToBlocks(html, { promoteHeadings: true }) : []
    if (!blocks.length && text) blocks = textToBlocks(text)
    if (!blocks.length) { setAnnounce('Nothing that can be pasted here — pictures and tables are not supported.'); return }
    // A single paragraph is pasted inline so it can land mid-sentence.
    const frag = blocks.length === 1 && blocks[0].type === 'p' ? runsToHtml(blocks[0].runs) : blocksToHtml(blocks)
    exec('insertHTML', toEditorHtml(frag))
    emit()
    refreshFmt()
    setAnnounce(html
      ? 'Pasted. Bold, italics, underline, larger text, lists and links were kept; colours, fonts, pictures and tables were removed.'
      : 'Pasted as plain text.')
  }

  // ── Links ──────────────────────────────────────────────────────────────────
  const anchorAtCaret = () => {
    const at = elementAtCaret()
    const a = at && at.closest('a')
    return a && edRef.current.contains(a) ? a : null
  }

  const openLink = () => {
    // Called with the selection still in the editing area (mousedown is
    // cancelled on the button; Ctrl+K fires from inside it).
    captureSelection()
    const a = anchorAtCaret()
    setLinkUrl(a ? (a.getAttribute('href') || '').replace(/^mailto:/i, '') : '')
    setLinkErr('')
    setLinkOpen(true)
  }
  useEffect(() => { if (linkOpen && linkInputRef.current) linkInputRef.current.focus() }, [linkOpen])

  const closeLink = () => { setLinkOpen(false); setLinkErr(''); focusEditor() }

  const applyLink = () => {
    const url = normalizeLinkInput(linkUrl)
    if (!url) { setLinkErr('Enter a web address such as sctcc.edu/tour, or an email address.'); return }
    focusEditor()
    const sel = document.getSelection()
    const a = anchorAtCaret()
    if (a && sel && sel.isCollapsed) a.setAttribute('href', url)                       // caret inside a link: retarget it
    else if (sel && sel.isCollapsed) exec('insertHTML', `<a href="${escAttr(url)}">${escAttr(linkUrl.trim())}</a>`)
    else exec('createLink', url)
    emit()
    refreshFmt()
    setLinkOpen(false)
    setLinkErr('')
    setAnnounce('Link added.')
  }

  const removeLink = () => {
    focusEditor()
    const sel = document.getSelection()
    const a = anchorAtCaret()
    if (a && sel && sel.isCollapsed) {
      const range = document.createRange()
      range.selectNodeContents(a)
      sel.removeAllRanges()
      sel.addRange(range)
    }
    exec('unlink')
    emit()
    refreshFmt()
    setLinkOpen(false)
    setAnnounce('Link removed.')
  }

  const onKeyDown = (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openLink() }
  }

  // Leaving the whole control: swap the browser's own markup for the clean
  // version so what is on screen is exactly what will be saved and printed.
  const onWrapBlur = (e) => {
    if (wrapRef.current && wrapRef.current.contains(e.relatedTarget)) return
    const el = edRef.current
    if (!el) return
    const want = toEditorHtml(sanitizeRichHtml(el.innerHTML))
    if (el.innerHTML !== want) { el.innerHTML = want; savedRange.current = null }
    emit()
  }

  const sizeId = `${uid}-size`
  const linkId = `${uid}-link`
  const linkErrId = `${uid}-link-err`

  return (
    <div ref={wrapRef} onBlur={onWrapBlur} className="rounded-lg border border-surface-200 bg-white">
      <style>{EDITOR_CSS}</style>

      <div role="group" aria-label="Formatting" className="flex flex-wrap items-center gap-1.5 px-2 py-2 border-b border-surface-200 bg-surface-50 rounded-t-lg">
        <ToolButton label="Bold" shortcut="Ctrl+B" pressed={fmt.bold} onClick={() => run('bold')}><Bold size={16} aria-hidden="true" /></ToolButton>
        <ToolButton label="Italic" shortcut="Ctrl+I" pressed={fmt.italic} onClick={() => run('italic')}><Italic size={16} aria-hidden="true" /></ToolButton>
        <ToolButton label="Underline" shortcut="Ctrl+U" pressed={fmt.underline} onClick={() => run('underline')}><Underline size={16} aria-hidden="true" /></ToolButton>

        <label htmlFor={sizeId} className="sr-only">Text size</label>
        <select
          id={sizeId}
          value={fmt.size}
          onChange={e => setSize(e.target.value)}
          title="Text size"
          className="min-h-[44px] px-2 rounded-lg border border-surface-200 bg-white text-sm text-surface-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1"
        >
          <option value="normal">Normal text</option>
          <option value="large">Large text</option>
          <option value="heading">Heading</option>
        </select>

        <ToolButton label="Bulleted list" pressed={fmt.ul} onClick={() => run('insertUnorderedList')}><List size={16} aria-hidden="true" /></ToolButton>
        <ToolButton label="Numbered list" pressed={fmt.ol} onClick={() => run('insertOrderedList')}><ListOrdered size={16} aria-hidden="true" /></ToolButton>
        <ToolButton label={fmt.link ? 'Edit link' : 'Add link'} shortcut="Ctrl+K" onClick={openLink}><LinkIcon size={16} aria-hidden="true" /></ToolButton>
        {fmt.link && (
          <ToolButton label="Remove link" onClick={removeLink}><Unlink size={16} aria-hidden="true" /></ToolButton>
        )}
        <ToolButton label="Clear formatting" onClick={clearFormatting}><RemoveFormatting size={16} aria-hidden="true" /></ToolButton>
      </div>

      {linkOpen && (
        <div className="flex flex-wrap items-end gap-2 px-3 py-2 border-b border-surface-200 bg-surface-50">
          <div className="flex-1 min-w-[220px]">
            <label htmlFor={linkId} className="block text-xs font-semibold text-surface-600 mb-1">Link address</label>
            <input
              id={linkId}
              ref={linkInputRef}
              type="text"
              inputMode="url"
              value={linkUrl}
              onChange={e => { setLinkUrl(e.target.value); if (linkErr) setLinkErr('') }}
              onKeyDown={e => {
                if (e.key === 'Enter') { e.preventDefault(); applyLink() }
                // Stop here so Escape closes this box, not the whole wizard.
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeLink() }
              }}
              aria-invalid={linkErr ? 'true' : undefined}
              aria-describedby={linkErr ? linkErrId : undefined}
              placeholder="sctcc.edu/tour  or  name@sctcc.edu"
              className="w-full min-h-[44px] px-3 py-2 border border-surface-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-500/40 focus:border-brand-400"
            />
          </div>
          <button type="button" onClick={applyLink}
            className="min-h-[44px] px-4 text-sm font-semibold bg-brand-600 text-white rounded-lg hover:bg-brand-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            Apply
          </button>
          <button type="button" onClick={closeLink}
            className="min-h-[44px] px-4 text-sm border border-surface-200 rounded-lg text-surface-700 bg-white hover:bg-surface-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1">
            Cancel
          </button>
          {linkErr && <p id={linkErrId} role="alert" className="w-full text-xs text-red-700">{linkErr}</p>}
        </div>
      )}

      <div
        ref={edRef}
        id={id}
        className="rt-editor px-3 py-2.5 rounded-b-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/60 overflow-y-auto"
        style={{ minHeight, maxHeight: 420 }}
        contentEditable
        suppressContentEditableWarning
        tabIndex={0}
        role="textbox"
        aria-multiline="true"
        aria-labelledby={labelledBy}
        aria-label={labelledBy ? undefined : ariaLabel}
        aria-describedby={describedBy}
        data-empty={empty ? 'true' : undefined}
        data-placeholder={placeholder}
        spellCheck
        onFocus={() => exec('defaultParagraphSeparator', 'p')}
        onBlur={captureSelection}
        onInput={emit}
        onPaste={onPaste}
        onKeyDown={onKeyDown}
      />

      <span className="sr-only" role="status" aria-live="polite">{announce}</span>
    </div>
  )
}
