// Side panel showing the paper with pdf.js. Opening a quote jumps to the passage and highlights it,
// so cards only need a small quote marker instead of the full text.
//
// Locating the passage: pdf.js's own find needs the exact phrase, which fails on most real quotes
// (line-break hyphens, ligatures such as "ﬁ", curly quotes, extra spaces). We instead compare letters
// and digits only, first exactly and then by overlapping 12-character pieces (so a slightly
// paraphrased quote still lands on the right lines), and draw our own highlight over those lines.
import { useEffect, useRef, useState } from 'react'
import { GlobalWorkerOptions, getDocument, type PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { EventBus, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'

GlobalWorkerOptions.workerSrc = workerUrl

export interface PdfTarget {
  page: number
  text?: string // passage to highlight
  verified?: boolean // false: the passage was not found in the paper's text when the answer was made
  key: number // changes on every request, so asking for the same quote again re-highlights it
}

interface Item {
  str: string
  transform: number[]
  width: number
  height: number
}

/** A rectangle as fractions of the page (so it stays right at every zoom level of the viewer). */
interface Box {
  left: number
  top: number
  width: number
  height: number
}

interface Found {
  page: number
  boxes: Box[]
  topPdfY: number // top of the passage in PDF units, for scrolling
  exact: boolean
}

type Status = { kind: 'searching' } | { kind: 'found'; page: number; exact: boolean } | { kind: 'missing'; page: number }

const PIECE = 12 // characters per piece for the partial match (small enough to step over a changed word)
const HL_CLASS = 'quote-hl-layer'

/** Letters and digits only, lower-case, ligatures expanded. Character i came from text item `owner[i]`,
 *  at position `pos[i]` of that item's string. `skipNumbers` drops items that are just a number, such as
 *  the line numbers in the margin of review copies, which otherwise split the quote's text. */
function normalise(items: Item[], skipNumbers = false): { text: string; owner: number[]; pos: number[] } {
  let text = ''
  const owner: number[] = []
  const pos: number[] = []
  items.forEach((item, i) => {
    if (skipNumbers && /^\s*\d{1,4}\s*$/.test(item.str)) return
    Array.from(item.str).forEach((raw, p) => {
      for (const ch of raw.normalize('NFKC').toLowerCase()) {
        if (/[\p{L}\p{N}]/u.test(ch)) {
          text += ch
          owner.push(i)
          pos.push(p)
        }
      }
    })
  })
  return { text, owner, pos }
}

const normaliseQuote = (q: string) => normalise([{ str: q, transform: [], width: 0, height: 0 }]).text

/** Character range of the quote in the page text: exact, else the largest consistent group of pieces. */
// Very short quotes (a table cell such as "35e / 55g") are only trusted on the page the answer cited.
function exactMatch(page: string, quote: string, cited: boolean) {
  const at = quote.length < (cited ? 4 : 10) ? -1 : page.indexOf(quote)
  return at >= 0 ? { start: at, end: at + quote.length, exact: true } : null
}

function closeMatch(page: string, quote: string): { start: number; end: number; exact: boolean } | null {
  if (quote.length < PIECE * 2) return null

  const hits: { offset: number; pos: number }[] = []
  let pieces = 0
  for (let o = 0; o + PIECE <= quote.length; o += PIECE / 2) {
    pieces++
    const pos = page.indexOf(quote.slice(o, o + PIECE))
    if (pos >= 0) hits.push({ offset: o, pos })
  }
  // Pieces of the same passage agree on where the quote would start (pos - offset), give or take edits.
  const slack = Math.max(30, quote.length * 0.3)
  let best: typeof hits = []
  for (const h of hits) {
    const group = hits.filter((g) => Math.abs(g.pos - g.offset - (h.pos - h.offset)) <= slack)
    if (group.length > best.length) best = group
  }
  if (best.length < Math.max(3, Math.ceil(pieces * 0.3))) return null
  return {
    start: Math.min(...best.map((h) => h.pos)),
    end: Math.max(...best.map((h) => h.pos + PIECE)),
    exact: false,
  }
}

/** Search the cited page first, then its neighbours, then the rest. */
async function locate(doc: PDFDocumentProxy, quote: string, cited: number): Promise<Found | null> {
  const q = normaliseQuote(quote)
  const n = doc.numPages
  const order = [cited, cited + 1, cited - 1, ...Array.from({ length: n }, (_, i) => i + 1)]
    .filter((p, i, all) => p >= 1 && p <= n && all.indexOf(p) === i)
  for (const pageNumber of order) {
    const page = await doc.getPage(pageNumber)
    const items = (await page.getTextContent()).items.filter((i) => 'str' in i) as Item[]
    // Exact first (with, then without, number-only items), then the closest partial match.
    const versions = [normalise(items), normalise(items, true)]
    let found: { v: (typeof versions)[number]; m: NonNullable<ReturnType<typeof closeMatch>> } | null = null
    const tests = [(t: string) => exactMatch(t, q, pageNumber === cited), (t: string) => closeMatch(t, q)]
    for (const test of tests) {
      for (const v of versions) {
        const m = test(v.text)
        if (m && !found) found = { v, m }
      }
    }
    if (!found) continue
    const { v: { owner, pos }, m } = found

    // The matched characters of each item (an item is usually one line of text).
    const spans = new Map<number, { from: number; to: number }>()
    for (let c = m.start; c < m.end; c++) {
      const span = spans.get(owner[c])
      spans.set(owner[c], span ? { from: Math.min(span.from, pos[c]), to: Math.max(span.to, pos[c]) } : { from: pos[c], to: pos[c] })
    }
    const viewport = page.getViewport({ scale: 1 })
    const used = [...spans.keys()].map((i) => items[i])
    // One rectangle per text line: pieces whose baselines agree are merged.
    const lines = new Map<number, { x1: number; x2: number; y1: number; y2: number }>()
    for (const [i, span] of spans) {
      const it = items[i]
      const size = it.height || Math.hypot(it.transform[2], it.transform[3]) || 10
      const chars = Array.from(it.str).length || 1
      // Characters are spread evenly across the item's width: close enough for a highlight.
      const x = it.transform[4] + (it.width * span.from) / chars
      const xEnd = it.transform[4] + (it.width * (span.to + 1)) / chars
      const y = it.transform[5]
      const [ax, ay] = viewport.convertToViewportPoint(x, y - size * 0.22) as number[]
      const [bx, by] = viewport.convertToViewportPoint(xEnd, y + size * 0.85) as number[]
      const r = { x1: Math.min(ax, bx), x2: Math.max(ax, bx), y1: Math.min(ay, by), y2: Math.max(ay, by) }
      const key = Math.round(r.y2 / 3)
      const line = lines.get(key)
      lines.set(key, line
        ? { x1: Math.min(line.x1, r.x1), x2: Math.max(line.x2, r.x2), y1: Math.min(line.y1, r.y1), y2: Math.max(line.y2, r.y2) }
        : r)
    }
    const pad = 1.5
    const boxes = [...lines.values()].map((r) => ({
      left: (r.x1 - pad) / viewport.width,
      top: r.y1 / viewport.height,
      width: (r.x2 - r.x1 + pad * 2) / viewport.width,
      height: (r.y2 - r.y1) / viewport.height,
    }))
    const topPdfY = Math.max(...used.map((it) => it.transform[5] + (it.height || 10)))
    return { page: pageNumber, boxes, topPdfY, exact: m.exact }
  }
  return null
}

function drawHighlight(viewer: PDFViewer, found: Found) {
  const div = viewer.getPageView(found.page - 1)?.div as HTMLDivElement | undefined
  if (!div || div.querySelector(`.${HL_CLASS}`)) return
  const layer = document.createElement('div')
  layer.className = HL_CLASS
  for (const b of found.boxes) {
    const mark = document.createElement('div')
    mark.className = 'quote-hl'
    Object.assign(mark.style, {
      left: `${b.left * 100}%`, top: `${b.top * 100}%`, width: `${b.width * 100}%`, height: `${b.height * 100}%`,
    })
    layer.appendChild(mark)
  }
  div.appendChild(layer)
}

export function PdfPanel({ url, target, onPageChange }: {
  url: string
  target: PdfTarget
  onPageChange?: (page: number) => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const viewerRef = useRef<{ viewer: PDFViewer; bus: EventBus; ready: Promise<PDFDocumentProxy> } | null>(null)
  const pageCallback = useRef(onPageChange)
  useEffect(() => {
    pageCallback.current = onPageChange
  }, [onPageChange])

  // One viewer per document.
  useEffect(() => {
    const container = containerRef.current!
    const bus = new EventBus()
    const linkService = new PDFLinkService({ eventBus: bus })
    const viewer = new PDFViewer({ container, eventBus: bus, linkService, removePageBorders: true })
    linkService.setViewer(viewer)
    let cancelled = false
    const task = getDocument({ url })
    const ready = new Promise<PDFDocumentProxy>((resolve) => {
      bus.on('pagesinit', () => {
        viewer.currentScaleValue = 'page-width'
        void task.promise.then(resolve)
      })
    })
    bus.on('pagechanging', (e: { pageNumber: number }) => pageCallback.current?.(e.pageNumber))
    viewerRef.current = { viewer, bus, ready }
    task.promise.then(
      (d: PDFDocumentProxy) => {
        if (cancelled) return
        viewer.setDocument(d)
        linkService.setDocument(d)
      },
      (err: unknown) => {
        if (!cancelled) console.error('Could not load the paper', err) // cancelled: replaced by a newer load
      },
    )
    return () => {
      cancelled = true
      viewerRef.current = null
      void task.destroy()
    }
  }, [url])

  // Jump to the passage and highlight it (or say plainly that it could not be found).
  useEffect(() => {
    const v = viewerRef.current
    if (!v) return
    let stop = false
    let onRendered: ((e: { pageNumber: number }) => void) | null = null
    const text = target.text?.trim()
    setStatus(text ? { kind: 'searching' } : null)
    void v.ready.then(async (doc) => {
      if (stop) return
      containerRef.current?.querySelectorAll(`.${HL_CLASS}`).forEach((el) => el.remove())
      const page = Math.min(Math.max(1, target.page), doc.numPages)
      v.viewer.currentPageNumber = page
      if (!text) return
      const found = await locate(doc, text, page)
      if (stop) return
      if (!found) return setStatus({ kind: 'missing', page })

      drawHighlight(v.viewer, found)
      // pdf.js rebuilds a page's element when it re-renders it (zoom, scrolling far away): redraw then.
      onRendered = (e) => {
        if (e.pageNumber === found.page) drawHighlight(v.viewer, found)
      }
      v.bus.on('pagerendered', onRendered)
      v.viewer.scrollPageIntoView({
        pageNumber: found.page,
        destArray: [null, { name: 'XYZ' }, null, found.topPdfY + 140, null],
      })
      setStatus({ kind: 'found', page: found.page, exact: found.exact })
    })
    return () => {
      stop = true
      if (onRendered) v.bus.off('pagerendered', onRendered)
    }
  }, [target])

  const quote = target.text?.trim()
  return (
    <div className="pdf-viewer-host">
      {quote && status && (
        <div className={`pdf-quote pdf-quote-${status.kind}`} role="status">
          <q className="pdf-quote-text">{quote}</q>
          <span className="pdf-quote-status">
            {status.kind === 'searching' && 'Finding the passage…'}
            {status.kind === 'found' && (status.exact
              ? `Highlighted on page ${status.page}`
              : `Closest matching lines highlighted on page ${status.page}`)}
            {status.kind === 'missing' && `This passage was not found in the paper's text; showing page ${status.page}.`}
          </span>
        </div>
      )}
      <div className="pdf-viewer-frame">
        <div ref={containerRef} className="pdf-viewer-container">
          <div className="pdfViewer" />
        </div>
      </div>
    </div>
  )
}
