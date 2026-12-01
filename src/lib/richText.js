/**
 * RICT CMMS — formatted ("rich") text shared helpers
 *
 * One small, deliberately limited vocabulary of formatting, shared by
 * everything that touches a formatted field:
 *
 *   - RichTextEditor.jsx       cleans what is typed and what is pasted
 *   - SyllabusWizard.jsx       prints it in the HTML / PDF syllabus
 *   - syllabusDocx.js          converts it to real Word paragraphs
 *
 * What is kept
 *   Paragraphs, line breaks and blank lines, bold, italic, underline, one
 *   "large text" size, headings, bulleted and numbered lists, and links.
 *
 * What is dropped (on purpose)
 *   Colours, fonts, exact point sizes, tables, images, alignment and anything
 *   else. Pasted colours fail contrast checks, images need alt text, and every
 *   extra construct is one more thing the Word export would have to reproduce
 *   exactly for the syllabus to keep its 100% accessibility score.
 *
 * How it works
 *   Everything goes through ONE parser: HTML → a flat list of "blocks" → back
 *   out as clean HTML (or, in syllabusDocx.js, as Word paragraphs). Because
 *   the print and Word outputs are both built from the same block list they
 *   cannot drift apart, and because the stored value is re-parsed every time
 *   it is used, nothing in the database is ever trusted as-is — a script tag
 *   or an onclick attribute simply has no way to be written back out.
 *
 *   Block:  { type: 'p' | 'h' | 'ul' | 'ol' | 'blank', runs: Run[] }
 *   Run:    { text, b?, i?, u?, lg?, href? }   or   { br: true }
 *
 * Needs a browser (DOMParser). Not used on the server.
 *
 * File: src/lib/richText.js
 */

/** Default heading for the syllabus's optional special section. */
export const DEFAULT_SPECIAL_SECTION_TITLE = 'Special Notes for This Course'

// Text at or above this size counts as "large". Word's normal text is 11–12pt,
// so 13pt is the first size someone chose on purpose.
const LARGE_MIN_PT = 13

// Never walked into — their content is not text the author meant to keep.
const DROP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'META', 'LINK', 'TITLE', 'HEAD', 'BASE', 'IFRAME', 'FRAME',
  'OBJECT', 'EMBED', 'APPLET', 'IMG', 'SVG', 'MATH', 'VIDEO', 'AUDIO', 'CANVAS',
  'PICTURE', 'SOURCE', 'INPUT', 'BUTTON', 'SELECT', 'TEXTAREA', 'NOSCRIPT',
  'TEMPLATE', 'XML', 'COLGROUP', 'COL',
])

// Start a new block. Anything not listed here is treated as inline.
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'PRE',
  'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'CENTER',
  'ADDRESS', 'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'TABLE', 'THEAD',
  'TBODY', 'TFOOT', 'TR', 'TD', 'TH', 'CAPTION', 'FORM', 'FIELDSET', 'HR',
])

const LIST_TYPES = new Set(['ul', 'ol'])
const ASCII_WS = /[ \t\r\n\f]+/g
const ONLY_ASCII_WS = /^[ \t\r\n\f]*$/
const NO_FORMAT = Object.freeze({ b: false, i: false, u: false, lg: false, href: '' })

// ─── Small helpers ───────────────────────────────────────────────────────────

function escText(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u00a0/g, '&nbsp;')
}
function escAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * A link address that is safe to print, or '' when it is not.
 * Only web, email and phone links are kept — never javascript:, data:, file:
 * or a relative address (which would point nowhere in a PDF anyway).
 */
export function safeHref(raw) {
  // eslint-disable-next-line no-control-regex
  const v = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (!v) return ''
  if (/^(https?:\/\/|mailto:|tel:)/i.test(v)) return v
  if (/^www\./i.test(v)) return `https://${v}`
  return ''
}

/**
 * Turn what someone typed into the link box into a full address:
 * "sctcc.edu/tour" → https://…, "me@sctcc.edu" → mailto:…  Returns '' when
 * it cannot be made into a safe link.
 */
export function normalizeLinkInput(raw) {
  const v = String(raw || '').trim()
  if (!v) return ''
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return safeHref(v)          // already has a scheme
  if (/^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/.test(v)) return `mailto:${v}`
  if (/^[^\s/]+\.[^\s/]{2,}(\/\S*)?$/.test(v)) return `https://${v}`
  return ''
}

/** style="a: b; c: d" → { a: 'b', c: 'd' } (lower-cased), or null. */
function parseStyle(el) {
  const s = el.getAttribute('style')
  if (!s) return null
  const out = {}
  for (const decl of s.split(';')) {
    const i = decl.indexOf(':')
    if (i < 0) continue
    out[decl.slice(0, i).trim().toLowerCase()] = decl.slice(i + 1).trim().toLowerCase()
  }
  return out
}

/** true = large, false = normal, null = says nothing about size. */
function largeFromFontSize(v) {
  if (!v) return null
  if (/^(xx-small|x-small|small|smaller|medium)$/.test(v)) return false
  if (/^(large|x-large|xx-large|xxx-large|larger)$/.test(v)) return true
  const m = v.match(/^(-?[\d.]+)\s*(pt|px|em|rem|%)$/)
  if (!m) return null
  const n = parseFloat(m[1])
  if (Number.isNaN(n)) return null
  if (m[2] === 'pt') return n >= LARGE_MIN_PT
  if (m[2] === 'px') return n * 0.75 >= LARGE_MIN_PT
  if (m[2] === '%') return n >= 115
  return n >= 1.15 // em / rem
}

/** The formatting in force inside `el`, given what was in force outside it. */
function formatInside(tag, el, st, fmt) {
  let f = fmt
  const set = (k, v) => { if (f[k] !== v) f = { ...f, [k]: v } }

  if (tag === 'B' || tag === 'STRONG') set('b', true)
  else if (tag === 'I' || tag === 'EM' || tag === 'CITE') set('i', true)
  else if (tag === 'U' || tag === 'INS') set('u', true)
  else if (tag === 'A') {
    const href = safeHref(el.getAttribute('href'))
    if (href) set('href', href)
  } else if (tag === 'FONT') {
    // <font size="5"> is what the browser's own "font size" command writes.
    const size = String(el.getAttribute('size') || '').trim()
    if (size.startsWith('+')) set('lg', true)
    else if (size.startsWith('-')) set('lg', false)
    else if (size) { const n = parseInt(size, 10); if (!Number.isNaN(n)) set('lg', n >= 4) }
  } else if (tag === 'BIG') set('lg', true)

  if (/(^|\s)rt-large(\s|$)/.test(el.getAttribute('class') || '')) set('lg', true)

  // Inline style wins over the tag — Google Docs wraps everything in
  // <b style="font-weight:normal">, which must NOT read as bold.
  if (st) {
    const w = st['font-weight']
    if (w) {
      if (/^(bold|bolder|[6-9]00)$/.test(w)) set('b', true)
      else if (/^(normal|lighter|[1-5]00)$/.test(w)) set('b', false)
    }
    const fs = st['font-style']
    if (fs) {
      if (/^(italic|oblique)/.test(fs)) set('i', true)
      else if (fs === 'normal') set('i', false)
    }
    const td = st['text-decoration-line'] || st['text-decoration']
    if (td) {
      if (td.includes('underline')) set('u', true)
      else if (/^none\b/.test(td)) set('u', false)
    }
    const lg = largeFromFontSize(st['font-size'])
    if (lg !== null) set('lg', lg)
  }
  return f
}

// ─── HTML → blocks ───────────────────────────────────────────────────────────

function openBlock(ctx) {
  if (!ctx.cur) ctx.cur = { type: ctx.pending, runs: [], word: ctx.word, sp: true }
  return ctx.cur
}

function closeBlock(ctx) {
  const b = ctx.cur
  ctx.cur = null
  if (!b) return

  // A browser does not draw the LAST <br> in a block — "text<br>" is one line
  // and "text<br><br>" is one line plus one blank line. Peel them off and
  // re-add the extras as blank lines after the block.
  let trailingBreaks = 0
  while (b.runs.length && b.runs[b.runs.length - 1].br) { b.runs.pop(); trailingBreaks += 1 }

  // Trim trailing space: source-code indentation, or the non-breaking space a
  // browser leaves at the end of a line that was typed with a space after it.
  for (;;) {
    const last = b.runs[b.runs.length - 1]
    if (!last || last.br) break
    last.text = last.text.replace(/[ \t\r\n\f\u00a0]+$/, '')
    if (last.text) break
    b.runs.pop()
  }

  // Merge neighbouring runs that carry identical formatting.
  const runs = []
  for (const r of b.runs) {
    const p = runs[runs.length - 1]
    if (p && !p.br && !r.br && p.b === r.b && p.i === r.i && p.u === r.u && p.lg === r.lg && p.href === r.href) {
      p.text += r.text
    } else runs.push({ ...r })
  }

  // A browser's editing area swaps an ordinary space for a non-breaking one
  // whenever the space sits at the edge of a piece of text ("Email" + nbsp +
  // a link). Left alone, that glues two words together in Word so they can
  // never wrap apart. A single one BETWEEN two words goes back to a normal
  // space; runs of them (deliberate extra spacing) are left exactly as typed.
  const flat = runs.map(r => (r.br ? '\n' : r.text)).join('')
  const solid = (ch) => ch !== undefined && !/[\s\u00a0]/.test(ch)
  let pos = 0
  for (const r of runs) {
    if (r.br) { pos += 1; continue }
    let text = ''
    for (let k = 0; k < r.text.length; k++) {
      const ch = r.text[k]
      text += (ch === '\u00a0' && solid(flat[pos + k - 1]) && solid(flat[pos + k + 1])) ? ' ' : ch
    }
    pos += r.text.length
    r.text = text
  }

  const visible = runs.map(r => (r.br ? '' : r.text)).join('').replace(/[\s\u00a0]/g, '')
  if (!visible) {
    // Nothing but spaces — that is a blank line (Word writes its empty
    // paragraphs as <p>&nbsp;</p>).
    ctx.blocks.push({ type: 'blank', runs: [] })
  } else {
    let type = b.type
    // Word does not paste real lists — it pastes paragraphs with a hidden
    // marker. The marker tells us whether it was numbered or bulleted.
    if (b.word) type = /^\s*(\d+|[a-zA-Z]{1,3})[.)]\s*$/.test(ctx.marker.replace(/\u00a0/g, ' ')) ? 'ol' : 'ul'
    ctx.blocks.push({ type, runs })
  }
  for (let i = 1; i < trailingBreaks; i++) ctx.blocks.push({ type: 'blank', runs: [] })
}

function addText(ctx, raw, fmt) {
  let t = String(raw).replace(ASCII_WS, ' ')
  // Whitespace between blocks (the newlines and indentation of the source) is
  // not content. A non-breaking space IS — it survives this test.
  if (!ctx.cur && ONLY_ASCII_WS.test(t)) return
  const b = openBlock(ctx)
  if (b.sp && t[0] === ' ') t = t.slice(1)
  if (!t) return
  b.runs.push({ text: t, b: fmt.b, i: fmt.i, u: fmt.u, lg: fmt.lg, href: fmt.href })
  b.sp = t.endsWith(' ')
}

function addBreak(ctx) {
  // A <br> with nothing before it in its block is a blank line.
  if (!ctx.cur) { ctx.blocks.push({ type: 'blank', runs: [] }); return }
  ctx.cur.runs.push({ br: true })
  ctx.cur.sp = true
}

function walk(node, fmt, ctx) {
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType === 3) { addText(ctx, child.nodeValue, fmt); continue }
    if (child.nodeType !== 1) continue                       // comments etc.

    const tag = String(child.tagName || '').toUpperCase()
    if (DROP_TAGS.has(tag)) continue

    const st = parseStyle(child)
    if (st) {
      // Word's hidden list marker ("·" or "1.") — remember it, don't print it.
      if ((st['mso-list'] || '').replace(/\s/g, '') === 'ignore') { ctx.marker = child.textContent || ''; continue }
      if (st.display === 'none' || st.visibility === 'hidden' || st['mso-hide'] === 'all') continue
    }

    if (tag === 'BR') { addBreak(ctx); continue }

    const inner = formatInside(tag, child, st, fmt)

    if (tag === 'UL' || tag === 'OL') {
      closeBlock(ctx)
      ctx.lists.push(tag === 'OL' ? 'ol' : 'ul')
      walk(child, inner, ctx)
      closeBlock(ctx)
      ctx.lists.pop()
      continue
    }

    if (BLOCK_TAGS.has(tag)) {
      closeBlock(ctx)
      const prevPending = ctx.pending
      const prevWord = ctx.word
      let type = 'p'
      if (/^H[1-6]$/.test(tag)) type = 'h'
      else if (tag === 'LI') { type = ctx.lists[ctx.lists.length - 1] || 'ul'; ctx.liDepth += 1 }
      else if (ctx.liDepth > 0 && LIST_TYPES.has(prevPending)) type = prevPending   // <li><p>…</p></li>
      ctx.word = false
      if (type === 'p' && st && st['mso-list'] && st['mso-list'] !== 'none') { ctx.word = true; ctx.marker = '' }
      ctx.pending = type
      walk(child, inner, ctx)
      closeBlock(ctx)
      if (tag === 'LI') ctx.liDepth -= 1
      ctx.pending = prevPending
      ctx.word = prevWord
      continue
    }

    walk(child, inner, ctx)                                  // inline element
  }
}

/** Tidy the finished list: no blank lines at either end, no long runs of them. */
function tidyBlocks(blocks, { promoteHeadings = false } = {}) {
  const out = []
  let blanks = 0
  for (const b of blocks) {
    if (b.type === 'blank') {
      blanks += 1
      if (out.length && blanks <= 3) out.push(b)
      continue
    }
    blanks = 0
    if (promoteHeadings && b.type === 'p') {
      // Pasted text that is short, entirely bold AND entirely large was being
      // used as a heading. Make it a real one so a screen reader can find it.
      const text = b.runs.filter(r => !r.br)
      const len = text.reduce((n, r) => n + r.text.length, 0)
      if (text.length && text.length === b.runs.length && len <= 120 && text.every(r => r.b && r.lg)) {
        out.push({ ...b, type: 'h' })
        continue
      }
    }
    out.push(b)
  }
  while (out.length && out[out.length - 1].type === 'blank') out.pop()
  return out
}

/**
 * Parse any HTML — typed, pasted from Word / Google Docs / an email, or read
 * back from the database — into the block list.
 *
 * @param {string} html
 * @param {{ promoteHeadings?: boolean }} [opts]  promoteHeadings: turn short
 *        all-bold-and-large paragraphs into headings (used for pasted text).
 */
export function htmlToBlocks(html, opts = {}) {
  const src = String(html || '')
  if (!src.trim()) return []
  // A parsed document is inert: scripts do not run and images do not load.
  const doc = new DOMParser().parseFromString(src, 'text/html')
  const ctx = { blocks: [], cur: null, pending: 'p', word: false, marker: '', lists: [], liDepth: 0 }
  walk(doc.body, NO_FORMAT, ctx)
  closeBlock(ctx)
  return tidyBlocks(ctx.blocks, opts)
}

/** Plain text (no formatting on the clipboard) → blocks. Blank lines are kept. */
export function textToBlocks(text) {
  const blocks = []
  for (const line of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const t = line.replace(/\t/g, ' ').trim()
    if (!t) { blocks.push({ type: 'blank', runs: [] }); continue }
    const plain = (s) => [{ text: s, b: false, i: false, u: false, lg: false, href: '' }]
    const bul = t.match(/^[\u2022\u00b7\u25cf\u25e6\u2023*-]\s+(.*)$/)
    if (bul) { blocks.push({ type: 'ul', runs: plain(bul[1]) }); continue }
    const num = t.match(/^\d+[.)]\s+(.*)$/)
    if (num) { blocks.push({ type: 'ol', runs: plain(num[1]) }); continue }
    blocks.push({ type: 'p', runs: plain(t) })
  }
  return tidyBlocks(blocks)
}

// ─── Blocks → HTML ───────────────────────────────────────────────────────────

/** The inline content of one block. Headings ignore bold / large — the heading style governs. */
export function runsToHtml(runs, type = 'p') {
  const heading = type === 'h'
  return (runs || []).map(r => {
    if (r.br) return '<br>'
    let s = escText(r.text)
    if (r.u && !r.href) s = `<u>${s}</u>`                    // links are underlined already
    if (r.i) s = `<em>${s}</em>`
    if (r.b && !heading) s = `<strong>${s}</strong>`
    if (r.lg && !heading) s = `<span class="rt-large">${s}</span>`
    if (r.href) s = `<a href="${escAttr(r.href)}">${s}</a>`
    return s
  }).join('')
}

/** Blocks → the clean HTML that is stored, shown in the editor and printed. */
export function blocksToHtml(blocks) {
  const out = []
  let list = null
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null } }
  for (const b of blocks || []) {
    if (LIST_TYPES.has(b.type)) {
      if (list !== b.type) { closeList(); out.push(`<${b.type}>`); list = b.type }
      out.push(`<li>${runsToHtml(b.runs, b.type)}</li>`)
      continue
    }
    closeList()
    if (b.type === 'blank') out.push('<p><br></p>')
    else if (b.type === 'h') out.push(`<h3>${runsToHtml(b.runs, 'h')}</h3>`)
    else out.push(`<p>${runsToHtml(b.runs, 'p')}</p>`)
  }
  closeList()
  return out.join('')
}

// ─── Convenience ─────────────────────────────────────────────────────────────

/** Any HTML in → clean HTML out. '' when there is nothing to print. */
export function sanitizeRichHtml(html, opts) {
  return blocksToHtml(htmlToBlocks(html, opts))
}

/** True when the value would print nothing at all. */
export function richTextIsEmpty(html) {
  if (!html || !String(html).trim()) return true
  return htmlToBlocks(html).length === 0
}
