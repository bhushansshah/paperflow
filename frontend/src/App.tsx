import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DefaultStylePanel, Tldraw, useEditor, useValue, type Editor, type TLComponents } from 'tldraw'
import 'tldraw/tldraw.css'
import {
  api,
  type Graph,
  type GraphListItem,
  type GraphNode,
  type ModelInfo,
  type NodeAction,
  type NodeChange,
} from './api'
import { useDialogs } from './components/Dialog'
import { Elapsed } from './components/Elapsed'
import { HelpDialog } from './components/HelpDialog'
import { Icon } from './components/icons'
import { PdfPanel, type PdfTarget } from './components/PdfPanel'
import { friendlyError } from './errors'
import { GraphUiContext, isCard, type GraphUi, type Pending } from './graph/context'
import { PaperEdgeShapeUtil } from './graph/EdgeShape'
import { PAPER_NODE, PaperNodeShapeUtil, type PaperNodeShape } from './graph/PaperNodeShape'
import {
  guardGraphShapes, nodeShapeId, rerouteOnMove, syncGraph, type LayoutMemory, type LayoutMode,
} from './graph/sync'

const shapeUtils = [PaperNodeShapeUtil, PaperEdgeShapeUtil]

// Heuristic H8: the whiteboard's style panel only while drawing; no page menu or quick actions
// (their undo does not undo PaperFlow actions, which have their own Undo).
function DrawingStylePanel() {
  const editor = useEditor()
  const drawing = useValue('drawing', () =>
    editor.getCurrentToolId() !== 'select' ||
    editor.getSelectedShapes().some((s) => s.type !== 'paper-node' && s.type !== 'paper-edge'), [editor])
  return drawing ? <DefaultStylePanel /> : null
}
const canvasComponents: TLComponents = { StylePanel: DrawingStylePanel, PageMenu: null, QuickActions: null }

const PAPER_TYPES: Record<string, { label: string; hint: string }> = {
  method: { label: 'Method', hint: 'Proposes a new method, technique, model or system' },
  benchmark: { label: 'Benchmark', hint: 'Introduces a benchmark, dataset or evaluation framework' },
  survey: { label: 'Survey', hint: 'Reviews and organizes existing work' },
}

interface Toast {
  id: number
  text: string
  detail?: string
  kind: 'info' | 'error'
  action?: { label: string; run: () => void }
}

interface Busy {
  text: string
  since: number
  cancel?: () => void
}

type Snapshot = GraphNode[] // nodes as they were, parents first (for Undo)

export default function App() {
  const [dialogElement, dialogs] = useDialogs()
  const [models, setModels] = useState<ModelInfo[]>([])
  const [model, setModel] = useState('')
  const [graphs, setGraphs] = useState<GraphListItem[]>([])
  const [graph, setGraph] = useState<Graph | null>(null)
  const [pending, setPending] = useState<Map<string, Pending>>(new Map())
  const [heights, setHeights] = useState<Map<string, number>>(new Map())
  const [busy, setBusy] = useState<Busy | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [pdfTarget, setPdfTarget] = useState<PdfTarget | null>(null)
  const [pdfPage, setPdfPage] = useState(1) // page in view, shown in the panel header
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(readLayoutPref)
  const layoutMemory = useRef<LayoutMemory>({ graphId: null, lanes: null, mind: null })
  const [editor, setEditor] = useState<Editor | null>(null)
  const fittedGraph = useRef<string | null>(null)
  const [highlight, setHighlight] = useState<string | null>(null)
  const spotlight = useRef<string | null>(null) // a new card to bring into view once it is placed
  const restorePositions = useRef<Map<string, { x: number; y: number }> | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [helpOpen, setHelpOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)

  // --- messages (H1, H3, H9) ---------------------------------------------------------

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), [])

  /** A short note; disappears by itself (later if it offers an action such as Undo). */
  const notify = useCallback((text: string, action?: Toast['action']) => {
    const id = Date.now() + Math.random()
    setToasts((t) => [...t, { id, text, kind: 'info', action }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), action ? 12000 : 6000)
  }, [])

  /** A problem in plain words; stays until closed, with Retry when trying again can help. */
  const report = useCallback((err: unknown, retry?: () => void) => {
    const e = friendlyError(err)
    if (!e) return // the user cancelled
    const id = Date.now() + Math.random()
    const action = retry && e.retryable ? { label: 'Retry', run: retry } : undefined
    setToasts((t) => [...t, { id, text: e.message, detail: e.detail, kind: 'error', action }])
  }, [])

  const applyChange = useCallback((change: NodeChange) => {
    setGraph((g) => {
      if (!g) return g
      const deleted = new Set(change.deleted_ids)
      const updated = new Map(change.nodes.map((n) => [n.id, n]))
      const nodes = g.nodes.filter((n) => !deleted.has(n.id)).map((n) => updated.get(n.id) ?? n)
      for (const n of change.nodes) if (!g.nodes.some((m) => m.id === n.id)) nodes.push(n)
      return { ...g, nodes, usage: change.usage }
    })
  }, [])

  /** Run a request for a card, with its status, elapsed time and a Cancel button on the card. */
  const withPending = useCallback(
    async function run(nodeId: string, label: string, fn: (signal: AbortSignal) => Promise<NodeChange>): Promise<NodeChange | null> {
      const controller = new AbortController()
      setPending((p) => new Map(p).set(nodeId, { label, since: Date.now(), cancel: () => controller.abort() }))
      try {
        const change = await fn(controller.signal)
        applyChange(change)
        return change
      } catch (err) {
        if (controller.signal.aborted) notify('Cancelled.')
        else report(err, () => void run(nodeId, label, fn))
        return null
      } finally {
        setPending((p) => {
          const next = new Map(p)
          next.delete(nodeId)
          return next
        })
      }
    },
    [applyChange, notify, report],
  )

  const refreshGraphList = useCallback(() => {
    api.listGraphs().then(setGraphs, () => {})
  }, [])

  const openGraph = useCallback(
    async (id: string | null) => {
      setUrlGraph(id)
      setPdfTarget(null)
      setCollapsed(new Set())
      if (!id) {
        setGraph(null)
        return
      }
      try {
        setGraph(await api.getGraph(id))
      } catch (err) {
        report(err)
        setUrlGraph(null)
      }
    },
    [report],
  )

  // --- startup ------------------------------------------------------------------

  useEffect(() => {
    api.models().then((ms) => {
      setModels(ms)
      setModel(ms.find((m) => m.is_default)?.alias ?? ms[0]?.alias ?? '')
    }, (err) => report(err))
    refreshGraphList()
    const id = new URLSearchParams(window.location.search).get('graph')
    if (id)
      api.getGraph(id).then(setGraph, (err) => {
        report(err)
        setUrlGraph(null)
      })
  }, [refreshGraphList, report])

  // "/" jumps to the search box (H7)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement
      if (e.key !== '/' || el.closest('input, textarea, [contenteditable="true"]')) return
      e.preventDefault()
      searchRef.current?.focus()
      setSearchOpen(true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // --- the tree: collapsed branches, descendants ------------------------------------

  const tree = useMemo(() => {
    const kids = new Map<string, GraphNode[]>()
    for (const n of graph?.nodes ?? []) if (n.parent_id) kids.set(n.parent_id, [...(kids.get(n.parent_id) ?? []), n])
    for (const list of kids.values()) list.sort((a, b) => a.position - b.position)
    const below = (id: string): GraphNode[] => (kids.get(id) ?? []).flatMap((k) => [k, ...below(k.id)])
    return { kids, below }
  }, [graph])

  // Cards hidden because an ancestor's branch is collapsed (H7).
  const hiddenIds = useMemo(() => {
    const out = new Set<string>()
    for (const id of collapsed) for (const n of tree.below(id)) out.add(n.id)
    return out
  }, [collapsed, tree])
  const visibleNodes = useMemo(() => (graph?.nodes ?? []).filter((n) => !hiddenIds.has(n.id)), [graph, hiddenIds])

  // --- canvas sync ----------------------------------------------------------------

  useEffect(() => {
    if (!editor || !graph) return
    if (layoutMemory.current.graphId !== graph.id) layoutMemory.current = { graphId: graph.id, lanes: null, mind: null }
    // Cards of a collapsed branch keep their place for when it is opened again.
    const kept = new Map([...(layoutMemory.current.mind?.positions ?? [])].filter(([id]) => hiddenIds.has(id)))
    const keptSides = new Map([...(layoutMemory.current.mind?.sides ?? [])].filter(([id]) => hiddenIds.has(id)))
    syncGraph(editor, visibleNodes, heights, layoutMode, layoutMemory.current)
    if (layoutMemory.current.mind) {
      for (const [id, p] of kept) layoutMemory.current.mind.positions.set(id, p)
      for (const [id, s] of keptSides) layoutMemory.current.mind.sides.set(id, s)
    }
    // Undo of a layout change back to Manual: put the cards where the user had them.
    if (restorePositions.current && layoutMode === 'manual') {
      const saved = restorePositions.current
      restorePositions.current = null
      editor.run(() => {
        for (const [id, p] of saved) {
          const shape = editor.getShape(nodeShapeId(id))
          if (shape) editor.updateShape({ id: shape.id, type: PAPER_NODE, x: p.x, y: p.y })
        }
      }, { history: 'ignore' })
    }
    // A card the user just added: bring it into view and let it glow (H1).
    const id = spotlight.current
    if (id && heights.has(id)) {
      const shape = editor.getShape<PaperNodeShape>(nodeShapeId(id))
      const bounds = shape && editor.getShapePageBounds(shape)
      if (shape && bounds && shape.x > -50000) {
        spotlight.current = null
        if (!editor.getViewportPageBounds().contains(bounds)) {
          editor.centerOnPoint(bounds.center, { animation: { duration: 450 } })
        }
        setHighlight(id)
        setTimeout(() => setHighlight((h) => (h === id ? null : h)), 2500)
      }
    }
    // Fit the view once per graph, after every card has reported its height and the
    // heights have stopped changing (fonts and text wrapping settle over a few frames).
    if (fittedGraph.current === graph.id || !visibleNodes.filter(isCard).every((n) => heights.has(n.id))) return
    const graphId = graph.id
    const timer = setTimeout(() => {
      fittedGraph.current = graphId
      editor.zoomToFit({ animation: { duration: 250 } })
    }, 300)
    return () => clearTimeout(timer)
  }, [editor, graph, visibleNodes, hiddenIds, heights, layoutMode])

  const cardPositions = () => {
    const out = new Map<string, { x: number; y: number }>()
    for (const s of editor?.getCurrentPageShapes() ?? []) {
      if (s.type === PAPER_NODE) out.set((s as PaperNodeShape).props.nodeId, { x: s.x, y: s.y })
    }
    return out
  }

  // Manual mode: arrange everything in the compact layout once; Undo puts the cards back (H3).
  const tidyUp = () => {
    if (!editor || !graph) return
    const before = cardPositions()
    layoutMemory.current = { graphId: graph.id, lanes: null, mind: null }
    syncGraph(editor, visibleNodes, heights, 'mindmap', layoutMemory.current)
    layoutMemory.current.mind = null
    notify('Cards arranged in the compact layout.', {
      label: 'Undo',
      run: () => {
        restorePositions.current = before
        setGraph((g) => (g ? { ...g } : g)) // re-run the canvas sync, which restores them
      },
    })
  }

  // Changing the layout re-arranges every card; Undo brings back the previous arrangement (H3, H6).
  const changeLayout = (mode: LayoutMode) => {
    const previous = { mode: layoutMode, memory: copyMemory(layoutMemory.current), positions: cardPositions() }
    layoutMemory.current = { graphId: graph?.id ?? null, lanes: null, mind: null } // start the new layout fresh
    setLayoutMode(mode)
    writeLayoutPref(mode)
    notify(`Layout: ${LAYOUTS[mode].label}. Cards were re-arranged.`, {
      label: 'Undo',
      run: () => {
        layoutMemory.current = previous.memory
        if (previous.mode === 'manual') restorePositions.current = previous.positions
        setLayoutMode(previous.mode)
        writeLayoutPref(previous.mode)
      },
    })
  }

  // --- graph creation (with steps, elapsed time and Cancel: H1, H3) ----------------------

  const answerSeeds = useCallback(
    (g: Graph) => {
      const seeds = g.nodes.filter((n) => n.origin === 'template' && n.status === 'suggested')
      let done = 0
      const since = Date.now()
      const step = () => setBusy({ text: `Step 3 of 3: answering the starting questions (${done} of ${seeds.length} done)…`, since })
      step()
      return Promise.all(seeds.map((n) =>
        withPending(n.id, 'Answering…', (signal) => api.answer(n.id, model || undefined, false, signal)).finally(() => {
          done++
          step()
        }),
      )).finally(() => setBusy(null))
    },
    [withPending, model],
  )

  const chooseType = useCallback(
    async (g: Graph) => {
      const choice = await dialogs.choose({
        title: 'What kind of paper is this?',
        message: 'It looks like more than one type. Pick the one the graph should follow; it decides the first questions.',
        choices: g.paper_types.map((t) => ({ value: t, label: PAPER_TYPES[t]?.label ?? t, hint: PAPER_TYPES[t]?.hint })),
      })
      if (!choice) return null
      try {
        const started = await api.startGraph(g.id, choice, model || undefined)
        setGraph(started)
        return started
      } catch (err) {
        report(err)
        return null
      }
    },
    [dialogs, report, model],
  )

  const onUpload = async (file: File) => {
    const controller = new AbortController()
    const since = Date.now()
    try {
      setBusy({ text: 'Step 1 of 3: reading the paper…', since })
      const paper = await api.uploadPaper(file)
      setBusy({ text: 'Step 2 of 3: asking “What is this paper doing?”…', since, cancel: () => controller.abort() })
      let g: Graph | null = await api.createGraph(paper.id, model || undefined, controller.signal)
      setGraph(g)
      setCollapsed(new Set())
      setUrlGraph(g.id)
      setPdfTarget(null)
      setBusy(null)
      if (!g.selected_type) g = await chooseType(g)
      refreshGraphList()
      if (g?.selected_type) await answerSeeds(g)
    } catch (err) {
      if (controller.signal.aborted) notify('Cancelled. No graph was created.')
      else report(err, () => void onUpload(file))
    } finally {
      setBusy(null)
    }
  }

  const onChooseTypeLater = async () => {
    if (!graph) return
    const g = await chooseType(graph)
    if (g) await answerSeeds(g)
  }

  const onDeleteGraph = async () => {
    if (!graph) return
    const ok = await dialogs.confirm({
      title: 'Delete this graph?',
      message: `All ${graph.nodes.filter(isCard).length} cards will be deleted. This cannot be undone. The paper stays uploaded.`,
      confirmLabel: 'Delete graph',
      danger: true,
    })
    if (!ok) return
    try {
      await api.deleteGraph(graph.id)
      await openGraph(null)
      refreshGraphList()
    } catch (err) {
      report(err)
    }
  }

  // --- card actions -------------------------------------------------------------------

  /** The node and everything below it, parents first: what Undo puts back. */
  const snapshot = useCallback((nodeId: string): Snapshot => {
    const node = graph?.nodes.find((n) => n.id === nodeId)
    return node ? [node, ...tree.below(nodeId)] : []
  }, [graph, tree])

  const undoTo = useCallback((snap: Snapshot, what: string) => ({
    label: 'Undo',
    run: () => {
      if (!graph) return
      api.restore(graph.id, snap).then((change) => {
        applyChange(change)
        notify(`${what} undone.`)
      }, (err) => report(err))
    },
  }), [graph, applyChange, notify, report])

  const confirmReplace = useCallback(
    async (node: GraphNode, below: number) => {
      if (below === 0) return true
      const isRoot = node.origin === 'root'
      return dialogs.confirm({
        title: isRoot ? 'Restart the graph from this question?' : 'Replace this branch?',
        message: isRoot
          ? `Answering the main question again removes the whole graph below it (${plural(below, 'question')}). You can undo this afterwards.`
          : `A new answer replaces everything below this card (${plural(below, 'question')}), because those follow-ups were built on the old answer. You can undo this afterwards.`,
        confirmLabel: isRoot ? 'Restart from here' : 'Answer again',
        danger: true,
      })
    },
    [dialogs],
  )

  const runAction = useCallback(
    async (node: GraphNode, action: NodeAction) => {
      const snap = snapshot(node.id)
      const below = snap.length - 1
      const short = `“${node.question.slice(0, 50)}${node.question.length > 50 ? '…' : ''}”`
      switch (action) {
        case 'answer':
        case 'regenerate': {
          if (!(await confirmReplace(node, below))) return
          const wasCard = isCard(node)
          const change = await withPending(node.id, action === 'answer' ? 'Answering…' : 'Regenerating…',
            (signal) => api.answer(node.id, model || undefined, action === 'regenerate', signal))
          if (!change) return
          if (!wasCard) spotlight.current = node.id // a follow-up became a card: show it
          else notify(action === 'regenerate' ? 'Answer regenerated.' : 'Answered again.', undoTo(snap, 'The new answer'))
          return
        }
        case 'followups':
          await withPending(node.id, 'Suggesting follow-ups…', (signal) => api.followups(node.id, model || undefined, signal))
          return
        case 'delete': {
          const ok = await dialogs.confirm({
            title: 'Delete this card?',
            message: below ? `This also deletes the ${plural(below, 'question')} below it. You can undo this afterwards.` : 'You can undo this afterwards.',
            confirmLabel: 'Delete',
            danger: true,
          })
          if (!ok) return
          const change = await withPending(node.id, 'Deleting…', () => api.deleteNode(node.id))
          if (change) notify(`Deleted ${short}.`, undoTo(snap, 'Delete'))
          return
        }
        default:
          return // ask and edit happen inside the card
      }
    },
    [confirmReplace, dialogs, model, notify, snapshot, undoTo, withPending],
  )

  const askQuestion = useCallback(async (parent: GraphNode, question: string) => {
    const before = new Set(graph?.nodes.map((n) => n.id))
    const change = await withPending(parent.id, 'Answering your question…',
      (signal) => api.ask(parent.id, question, model || undefined, signal))
    const added = change?.nodes.find((n) => !before.has(n.id))
    if (added) spotlight.current = added.id
  }, [graph, model, withPending])

  const editQuestion = useCallback(async (node: GraphNode, question: string) => {
    const snap = [node]
    try {
      applyChange(await api.edit(node.id, question))
      notify(node.answer ? 'Question edited. Answer it again to update the answer.' : 'Question edited.', undoTo(snap, 'Edit'))
    } catch (err) {
      report(err)
    }
  }, [applyChange, notify, report, undoTo])

  const focusNode = useCallback((id: string) => {
    // open collapsed ancestors first
    const ancestors = new Set<string>()
    for (let p = graph?.nodes.find((n) => n.id === id)?.parent_id; p; p = graph?.nodes.find((n) => n.id === p)?.parent_id) ancestors.add(p)
    if ([...collapsed].some((c) => ancestors.has(c))) setCollapsed((s) => new Set([...s].filter((c) => !ancestors.has(c))))
    const shape = editor?.getShape(nodeShapeId(id))
    const bounds = shape && editor?.getShapePageBounds(shape)
    if (editor && bounds && shape.x > -50000) {
      // one smooth move, zoomed in enough to read the card
      editor.zoomToBounds(bounds, { targetZoom: Math.max(editor.getZoomLevel(), 0.8), animation: { duration: 450 } })
      setHighlight(id)
      setTimeout(() => setHighlight((h) => (h === id ? null : h)), 2500)
    } else {
      spotlight.current = id // in a collapsed branch: shown once it is placed again
    }
  }, [collapsed, editor, graph])

  const reportHeight = useCallback((nodeId: string, height: number) => {
    if (height <= 0) return // hidden element; keep the last real measurement
    setHeights((prev) => (prev.get(nodeId) === height ? prev : new Map(prev).set(nodeId, height)))
  }, [])

  const ui: GraphUi = useMemo(() => {
    const nodes = new Map((graph?.nodes ?? []).map((n) => [n.id, n]))
    const cardsBelow = (id: string) => tree.below(id).filter(isCard).length
    return {
      nodes,
      headline: graph?.headline ?? null,
      childrenOf: (id) => tree.kids.get(id) ?? [],
      pending,
      highlight,
      cardsBelow,
      hiddenBelow: (id) => (collapsed.has(id) ? cardsBelow(id) : 0),
      toggleCollapse: (id) => setCollapsed((s) => {
        const next = new Set(s)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      }),
      runAction: (node, action) => void runAction(node, action),
      askQuestion: (parent, question) => void askQuestion(parent, question),
      editQuestion: (node, question) => void editQuestion(node, question),
      openQuote: (q) => setPdfTarget({ page: q.page, text: q.text, verified: q.verified, key: Date.now() }),
      focusNode,
      reportHeight,
    }
  }, [graph, tree, pending, highlight, collapsed, runAction, askQuestion, editQuestion, focusNode, reportHeight])

  // --- search (H7) ------------------------------------------------------------------------

  const matches = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!graph || q.length < 2) return []
    return graph.nodes
      .filter((n) => isCard(n) && (n.question.toLowerCase().includes(q) || (n.answer ?? '').toLowerCase().includes(q)))
      .slice(0, 8)
  }, [graph, search])

  const goTo = (id: string) => {
    setSearchOpen(false)
    setSearch('')
    focusNode(id)
  }

  const currentModel = models.find((m) => m.alias === model)

  // --- render ---------------------------------------------------------------------------

  return (
    <div className="app">
      <header className="topbar">
        <h1>PaperFlow</h1>

        <select
          className="graph-select"
          value={graph?.id ?? ''}
          onChange={(e) => void openGraph(e.target.value || null)}
          onFocus={refreshGraphList}
          aria-label="Open a graph"
        >
          <option value="">Open a graph…</option>
          {graphs.map((g) => (
            <option key={g.id} value={g.id}>
              {(g.paper_title ?? 'Untitled').slice(0, 60)} · {new Date(g.created_at).toLocaleDateString()} · {plural(g.n_nodes, 'question')}
            </option>
          ))}
        </select>

        <label className={`btn btn-primary ${busy ? 'disabled' : ''}`}>
          New graph from PDF
          <input
            type="file"
            accept="application/pdf"
            hidden
            disabled={!!busy}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void onUpload(file)
            }}
          />
        </label>

        {busy && (
          <span className="busy" role="status">
            {busy.text} <Elapsed since={busy.since} />
            {busy.cancel && <button className="link-btn" onClick={busy.cancel}>Cancel</button>}
          </span>
        )}

        <span className="topbar-spacer" />

        {graph && (
          <>
            {!graph.selected_type && (
              <button className="btn btn-primary" onClick={() => void onChooseTypeLater()}>Choose paper type</button>
            )}
            <div className="search">
              <input
                ref={searchRef}
                className="search-input"
                value={search}
                placeholder="Find a question  /"
                aria-label="Find a question"
                onChange={(e) => {
                  setSearch(e.target.value)
                  setSearchOpen(true)
                }}
                onFocus={() => setSearchOpen(true)}
                onBlur={() => setTimeout(() => setSearchOpen(false), 150)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && matches[0]) goTo(matches[0].id)
                  if (e.key === 'Escape') {
                    setSearch('')
                    setSearchOpen(false)
                    ;(e.target as HTMLInputElement).blur()
                  }
                }}
              />
              {searchOpen && search.trim().length >= 2 && (
                <div className="search-results" role="listbox">
                  {matches.length === 0 && <div className="search-empty">No card mentions “{search.trim()}”.</div>}
                  {matches.map((n) => (
                    <button key={n.id} className="search-result" role="option" onMouseDown={(e) => e.preventDefault()}
                      onClick={() => goTo(n.id)}>
                      {n.question}
                      {hiddenIds.has(n.id) && <span className="search-hidden"> (in a hidden branch)</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <label className="model-picker" title={LAYOUTS[layoutMode].hint}>
              <span className="model-picker-label">Layout</span>
              <select value={layoutMode} onChange={(e) => changeLayout(e.target.value as LayoutMode)}>
                {(Object.keys(LAYOUTS) as LayoutMode[]).map((m) => (
                  <option key={m} value={m} title={LAYOUTS[m].hint}>{LAYOUTS[m].label}</option>
                ))}
              </select>
            </label>
            {layoutMode === 'manual' && (
              <button className="btn" onClick={tidyUp} title="Arrange all cards in the compact layout once (you can undo)">Tidy up</button>
            )}
            <button className="btn" onClick={() => setPdfTarget((t) => (t === null ? { page: 1, key: Date.now() } : null))}>
              {pdfTarget === null ? 'Show paper' : 'Hide paper'}
            </button>
            <button className="btn btn-danger" onClick={() => void onDeleteGraph()}>Delete graph</button>
          </>
        )}

        {/* Research details (model, cost) stay out of the way (H2, H8). */}
        <div className="settings">
          <button className="btn" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((o) => !o)}>Settings</button>
          {settingsOpen && (
            <div className="settings-panel" role="dialog" aria-label="Settings">
              <label className="settings-row">
                <span>AI model</span>
                <select value={model} onChange={(e) => setModel(e.target.value)}>
                  {models.map((m) => (
                    <option key={m.alias} value={m.alias} disabled={!m.available}>
                      {modelName(m)}{m.is_default ? ' (default)' : ''}{m.available ? '' : ' (no API key)'}
                    </option>
                  ))}
                </select>
              </label>
              <p className="settings-note">Used for every answer you request from now on. {currentModel ? `Provider: ${providerName(currentModel.provider)}.` : ''}</p>
              {graph && (
                <p className="settings-note">
                  This graph so far: {plural(graph.usage.calls, 'AI request')}, about ${graph.usage.cost_usd.toFixed(3)}.
                </p>
              )}
            </div>
          )}
        </div>
        <button className="btn help-btn" onClick={() => setHelpOpen(true)} aria-label="Help" title="How PaperFlow works">?</button>
      </header>

      <div className="workspace">
        <main className="canvas">
          {graph ? (
            <GraphUiContext.Provider value={ui}>
              <Tldraw
                key={graph.id}
                persistenceKey={`paperflow-${graph.id}`}
                shapeUtils={shapeUtils}
                components={canvasComponents}
                onMount={(ed) => {
                  setEditor(ed)
                  if (import.meta.env.DEV) (window as unknown as { editor: Editor }).editor = ed // for debugging
                  const unguard = guardGraphShapes(ed, () =>
                    notify('Cards can only be removed with their Delete button.'),
                  )
                  const unroute = rerouteOnMove(ed)
                  return () => {
                    unguard()
                    unroute()
                    setEditor(null)
                  }
                }}
              />
            </GraphUiContext.Provider>
          ) : (
            <EmptyState busy={busy} />
          )}
        </main>

        {graph && pdfTarget !== null && (
          <aside className="pdf-panel">
            <div className="pdf-header">
              <span className="pdf-header-title">
                <span className="pdf-header-paper">{graph.paper.title ?? graph.paper.filename}</span>
                <span className="pdf-header-page"> · page {pdfPage}</span>
              </span>
              <button className="btn btn-small" onClick={() => setPdfTarget(null)}>Close</button>
            </div>
            <PdfPanel url={api.pdfUrl(graph.paper.id)} target={pdfTarget} onPageChange={setPdfPage} />
          </aside>
        )}
      </div>

      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast toast-${t.kind}`} role={t.kind === 'error' ? 'alert' : 'status'}>
            <div className="toast-body">
              <span>{t.text}</span>
              {t.detail && <details className="toast-detail"><summary>Details</summary>{t.detail}</details>}
            </div>
            {t.action && (
              <button className="toast-action" onClick={() => {
                dismiss(t.id)
                t.action!.run()
              }}>{t.action.label}</button>
            )}
            <button className="toast-close" aria-label="Close" onClick={() => dismiss(t.id)}>×</button>
          </div>
        ))}
      </div>

      {helpOpen && <HelpDialog onClose={() => setHelpOpen(false)} />}
      {dialogElement}
    </div>
  )
}

function EmptyState({ busy }: { busy: Busy | null }) {
  return (
    <div className="empty">
      <h2>Turn a research paper into a question graph</h2>
      <p>
        Click <strong>New graph from PDF</strong> and choose a paper. PaperFlow answers “What is this paper doing?” and a
        few starting questions, each on its own card. Then grow the graph: on any card, the <Icon name="followups" size={13} /> button suggests
        next questions as numbered dots; pick one and press <strong>Answer</strong> to add it as a new card, or ask your own.
      </p>
      <p>Press <strong>?</strong> at the top right for a one-page guide.</p>
      {busy && <p className="busy">{busy.text}</p>}
    </div>
  )
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function setUrlGraph(id: string | null) {
  const url = new URL(window.location.href)
  if (id) url.searchParams.set('graph', id)
  else url.searchParams.delete('graph')
  window.history.replaceState(null, '', url)
}

function copyMemory(m: LayoutMemory): LayoutMemory {
  return {
    graphId: m.graphId,
    lanes: m.lanes ? new Map(m.lanes) : null,
    mind: m.mind ? { positions: new Map(m.mind.positions), sides: new Map(m.mind.sides) } : null,
  }
}

// Plain names for providers and models instead of internal ids (H2).
function providerName(p: string) {
  return ({ openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Google', openrouter: 'OpenRouter', fake: 'offline test model' } as Record<string, string>)[p] ?? p
}

function modelName(m: ModelInfo) {
  const id = m.model_id.split('/').at(-1)!
  const pretty = id.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '').replace(/(\d)-(\d)/g, '$1.$2').split('-')
    .map((w) => (/^(gpt|ai)$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1))).join(' ')
  return m.provider === 'fake' ? 'Offline test model (no cost)' : `${pretty} · ${providerName(m.provider)}`
}

const LAYOUTS: Record<LayoutMode, { label: string; hint: string }> = {
  mindmap: {
    label: 'Compact layout',
    hint: 'Cards grow outward from the main card: left cards to the left or below, right cards to the right or below, centre cards below. Families stay apart and arrows never cross or hide behind cards.',
  },
  lanes: {
    label: 'Lanes',
    hint: 'Each starting question gets its own lane; follow-ups sit indented below their question. A tall lane opens a second column.',
  },
  tree: { label: 'Tree', hint: 'Re-arrange the whole tree after every change (cards may move).' },
  manual: { label: 'Manual', hint: 'New cards appear next to their parent; nothing else moves. Arrange cards yourself.' },
}

function readLayoutPref(): LayoutMode {
  try {
    const v = localStorage.getItem('paperflow.layout')
    if (v === 'mindmap' || v === 'lanes' || v === 'tree' || v === 'manual') return v
    // Earlier versions had an on/off "Auto-layout" checkbox.
    if (localStorage.getItem('paperflow.autoLayout') === 'false') return 'manual'
  } catch {
    // storage unavailable: use the default
  }
  return 'mindmap'
}

function writeLayoutPref(mode: LayoutMode) {
  try {
    localStorage.setItem('paperflow.layout', mode)
  } catch {
    // storage unavailable; the preference just won't persist
  }
}
