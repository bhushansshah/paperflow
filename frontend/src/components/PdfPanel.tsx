// Side panel showing the paper with pdf.js. Opening a quote jumps to its page and highlights
// the passage (pdf.js find), so cards only need a small quote marker instead of the full text.
import { useEffect, useRef } from 'react'
import { GlobalWorkerOptions, getDocument, type PDFDocumentProxy } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { EventBus, FindState, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs'
import 'pdfjs-dist/web/pdf_viewer.css'

GlobalWorkerOptions.workerSrc = workerUrl

export interface PdfTarget {
  page: number
  text?: string // passage to highlight
  key: number // changes on every request, so asking for the same quote again re-highlights it
}

export function PdfPanel({ url, target }: { url: string; target: PdfTarget }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<{ viewer: PDFViewer; bus: EventBus; ready: Promise<void> } | null>(null)

  // One viewer per document.
  useEffect(() => {
    const container = containerRef.current!
    const bus = new EventBus()
    const linkService = new PDFLinkService({ eventBus: bus })
    const findController = new PDFFindController({ eventBus: bus, linkService })
    const viewer = new PDFViewer({ container, eventBus: bus, linkService, findController, removePageBorders: true })
    linkService.setViewer(viewer)
    let cancelled = false
    const ready = new Promise<void>((resolve) => {
      bus.on('pagesinit', () => {
        viewer.currentScaleValue = 'page-width'
        resolve()
      })
    })
    viewerRef.current = { viewer, bus, ready }
    const task = getDocument({ url })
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

  // Jump to the page, then highlight the passage (falling back to its first words, then the page).
  useEffect(() => {
    const v = viewerRef.current
    if (!v) return
    let stop = false
    void v.ready.then(() => {
      if (stop) return
      v.viewer.currentPageNumber = Math.min(Math.max(1, target.page), v.viewer.pagesCount)
      const text = target.text?.trim()
      if (!text) return
      const attempts = [text, text.split(/\s+/).slice(0, 8).join(' ')]
      const tryFind = (i: number) => {
        if (stop || i >= attempts.length) return
        const onState = (e: { state: number }) => {
          if (e.state === FindState.PENDING) return
          v.bus.off('updatefindcontrolstate', onState)
          if (e.state === FindState.NOT_FOUND) tryFind(i + 1)
        }
        v.bus.on('updatefindcontrolstate', onState)
        v.bus.dispatch('find', {
          source: null, type: '', query: attempts[i], caseSensitive: false, entireWord: false,
          highlightAll: false, findPrevious: false, matchDiacritics: false,
        })
      }
      tryFind(0)
    })
    return () => {
      stop = true
    }
  }, [target])

  return (
    <div className="pdf-viewer-host">
      <div ref={containerRef} className="pdf-viewer-container">
        <div className="pdfViewer" />
      </div>
    </div>
  )
}
