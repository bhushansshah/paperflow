import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tldraw, type Editor } from 'tldraw'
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
import { PdfPanel, type PdfTarget } from './components/PdfPanel'
import { GraphUiContext, isCard, type GraphUi } from './graph/context'
import { PaperEdgeShapeUtil } from './graph/EdgeShape'
import { PaperNodeShapeUtil } from './graph/PaperNodeShape'
import {
  guardGraphShapes, nodeShapeId, rerouteOnMove, syncGraph, type LayoutMemory, type LayoutMode,
} from './graph/sync'

const shapeUtils = [PaperNodeShapeUtil, PaperEdgeShapeUtil]

const PAPER_TYPES: Record<string, { label: string; hint: string }> = {
  method: { label: 'Method', hint: 'Proposes a new method, technique, model or system' },
  benchmark: { label: 'Benchmark', hint: 'Introduces a benchmark, dataset or evaluation framework' },
  survey: { label: 'Survey', hint: 'Reviews and organizes existing work' },
}

interface Toast {
  id: number
  text: string
}

export default function App() {
  const [dialogElement, dialogs] = useDialogs()
  const [models, setModels] = useState<ModelInfo[]>([])
  const [model, setModel] = useState('')
  const [graphs, setGraphs] = useState<GraphListItem[]>([])
  const [graph, setGraph] = useState<Graph | null>(null)
  const [pending, setPending] = useState<Map<string, string>>(new Map())
  const [heights, setHeights] = useState<Map<string, number>>(new Map())
  const [busy, setBusy] = useState<string | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [pdfTarget, setPdfTarget] = useState<PdfTarget | null>(null)
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(readLayoutPref)
  const layoutMemory = useRef<LayoutMemory>({ graphId: null, lanes: null, mind: null })
  const [editor, setEditor] = useState<Editor | null>(null)
  const fittedGraph = useRef<string | null>(null)

  // --- helpers ------------------------------------------------------------------

  const toast = useCallback((text: string) => {
    const id = Date.now() + Math.random()
    setToasts((t) => [...t, { id, text }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 7000)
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

  const withPending = useCallback(
    async (nodeId: string, label: string, fn: () => Promise<NodeChange>) => {
      setPending((p) => new Map(p).set(nodeId, label))
      try {
        applyChange(await fn())
      } catch (err) {
        toast(errorText(err))
      } finally {
        setPending((p) => {
          const next = new Map(p)
          next.delete(nodeId)
          return next
        })
      }
    },
    [applyChange, toast],
  )

  const refreshGraphList = useCallback(() => {
    api.listGraphs().then(setGraphs, () => {})
  }, [])

  const openGraph = useCallback(
    async (id: string | null) => {
      setUrlGraph(id)
      setPdfTarget(null)
      if (!id) {
        setGraph(null)
        return
      }
      try {
        setGraph(await api.getGraph(id))
      } catch (err) {
        toast(errorText(err))
        setUrlGraph(null)
      }
    },
    [toast],
  )

  // --- startup ------------------------------------------------------------------

  useEffect(() => {
    api.models().then((ms) => {
      setModels(ms)
      setModel(ms.find((m) => m.is_default)?.alias ?? ms[0]?.alias ?? '')
    }, () => toast('Backend not reachable. Start it with: uv run uvicorn paperflow.api.app:app --reload'))
    refreshGraphList()
    const id = new URLSearchParams(window.location.search).get('graph')
    if (id)
      api.getGraph(id).then(setGraph, (err) => {
        toast(errorText(err))
        setUrlGraph(null)
      })
  }, [refreshGraphList, toast])

  // --- canvas sync ----------------------------------------------------------------

  useEffect(() => {
    if (!editor || !graph) return
    if (layoutMemory.current.graphId !== graph.id) layoutMemory.current = { graphId: graph.id, lanes: null, mind: null }
    syncGraph(editor, graph.nodes, heights, layoutMode, layoutMemory.current)
    // Fit the view once per graph, after every box has reported its height and the
    // heights have stopped changing (fonts and text wrapping settle over a few frames).
    if (fittedGraph.current === graph.id || !graph.nodes.filter(isCard).every((n) => heights.has(n.id))) return
    const graphId = graph.id
    const timer = setTimeout(() => {
      fittedGraph.current = graphId
      editor.zoomToFit({ animation: { duration: 250 } })
    }, 300)
    return () => clearTimeout(timer)
  }, [editor, graph, heights, layoutMode])

  // Manual mode: arrange everything as a mind map once; the user's later moves are kept.
  const tidyUp = () => {
    if (!editor || !graph) return
    layoutMemory.current = { graphId: graph.id, lanes: null, mind: null }
    syncGraph(editor, graph.nodes, heights, 'mindmap', layoutMemory.current)
    layoutMemory.current.mind = null
  }

  const changeLayout = (mode: LayoutMode) => {
    layoutMemory.current = { graphId: graph?.id ?? null, lanes: null, mind: null } // start the new layout fresh
    setLayoutMode(mode)
    writeLayoutPref(mode)
  }

  // --- graph creation -------------------------------------------------------------

  const answerSeeds = useCallback(
    (g: Graph) => {
      const seeds = g.nodes.filter((n) => n.origin === 'template' && n.status === 'suggested')
      return Promise.all(seeds.map((n) => withPending(n.id, 'Answering…', () => api.answer(n.id, model || undefined))))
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
        toast(errorText(err))
        return null
      }
    },
    [dialogs, toast, model],
  )

  const onUpload = async (file: File) => {
    try {
      setBusy('Reading the paper…')
      const paper = await api.uploadPaper(file)
      setBusy('Asking: “What is this paper doing?”…')
      let g: Graph | null = await api.createGraph(paper.id, model || undefined)
      setGraph(g)
      setUrlGraph(g.id)
      setPdfTarget(null)
      setBusy(null)
      if (!g.selected_type) g = await chooseType(g)
      refreshGraphList()
      if (g?.selected_type) await answerSeeds(g)
    } catch (err) {
      toast(errorText(err))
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
      message: `All ${graph.nodes.length} nodes will be deleted. The paper stays uploaded.`,
      confirmLabel: 'Delete graph',
      danger: true,
    })
    if (!ok) return
    try {
      await api.deleteGraph(graph.id)
      await openGraph(null)
      refreshGraphList()
    } catch (err) {
      toast(errorText(err))
    }
  }

  // --- node actions -------------------------------------------------------------------

  const descendants = useCallback(
    (nodeId: string) => {
      if (!graph) return 0
      const kids = new Map<string, string[]>()
      for (const n of graph.nodes) if (n.parent_id) kids.set(n.parent_id, [...(kids.get(n.parent_id) ?? []), n.id])
      let count = 0
      const stack = [...(kids.get(nodeId) ?? [])]
      while (stack.length) {
        count++
        stack.push(...(kids.get(stack.pop()!) ?? []))
      }
      return count
    },
    [graph],
  )

  const confirmReplace = useCallback(
    async (node: GraphNode, below: number) => {
      if (below === 0) return true
      const isRoot = node.origin === 'root'
      return dialogs.confirm({
        title: isRoot ? 'Restart the graph from this question?' : 'Replace this branch?',
        message: isRoot
          ? `Answering the root again removes the whole graph below it (${plural(below, 'node')}). You'll grow a new graph from the new answer.`
          : `A new answer replaces everything below this node (${plural(below, 'node')}), because those follow-ups were built on the old answer.`,
        confirmLabel: isRoot ? 'Restart from here' : 'Answer again',
        danger: true,
      })
    },
    [dialogs],
  )

  const runAction = useCallback(
    async (node: GraphNode, action: NodeAction) => {
      const below = descendants(node.id)
      switch (action) {
        case 'answer':
          if (await confirmReplace(node, below)) await withPending(node.id, 'Answering…', () => api.answer(node.id, model || undefined))
          return
        case 'regenerate':
          if (await confirmReplace(node, below))
            await withPending(node.id, 'Regenerating…', () => api.answer(node.id, model || undefined, true))
          return
        case 'followups':
          await withPending(node.id, 'Suggesting follow-ups…', () => api.followups(node.id, model || undefined))
          return
        case 'edit': {
          const question = await dialogs.prompt({
            title: 'Edit question',
            initial: node.question,
            message: node.answer
              ? `The current answer will be marked outdated. Click "Answer" afterwards to get a new one${below ? `; that will replace the ${plural(below, 'node')} below it` : ''}.`
              : undefined,
          })
          if (question && question !== node.question) {
            try {
              applyChange(await api.edit(node.id, question))
            } catch (err) {
              toast(errorText(err))
            }
          }
          return
        }
        case 'delete': {
          const ok = await dialogs.confirm({
            title: 'Delete this question?',
            message: below ? `This also deletes the ${plural(below, 'node')} below it.` : 'This cannot be undone.',
            confirmLabel: 'Delete',
            danger: true,
          })
          if (ok) await withPending(node.id, 'Deleting…', () => api.deleteNode(node.id))
          return
        }
      }
    },
    [applyChange, confirmReplace, descendants, dialogs, model, toast, withPending],
  )

  const reportHeight = useCallback((nodeId: string, height: number) => {
    if (height <= 0) return // hidden element; keep the last real measurement
    setHeights((prev) => (prev.get(nodeId) === height ? prev : new Map(prev).set(nodeId, height)))
  }, [])

  const ui: GraphUi = useMemo(() => {
    const nodes = new Map((graph?.nodes ?? []).map((n) => [n.id, n]))
    const kids = new Map<string, GraphNode[]>()
    for (const n of graph?.nodes ?? []) if (n.parent_id) kids.set(n.parent_id, [...(kids.get(n.parent_id) ?? []), n])
    for (const list of kids.values()) list.sort((a, b) => a.position - b.position)
    return {
      nodes,
      headline: graph?.headline ?? null,
      childrenOf: (id) => kids.get(id) ?? [],
      pending,
      runAction: (node, action) => void runAction(node, action),
      askQuestion: (parent, question) =>
        void withPending(parent.id, 'Answering your question…', () => api.ask(parent.id, question, model || undefined)),
      openQuote: (q) => setPdfTarget({ page: q.page, text: q.text, key: Date.now() }),
      focusNode: (id) => {
        const shape = editor?.getShape(nodeShapeId(id))
        if (!editor || !shape) return
        editor.select(shape.id)
        editor.zoomToSelection({ animation: { duration: 300 } })
      },
      reportHeight,
    }
  }, [graph, pending, runAction, reportHeight, withPending, model, editor])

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
        >
          <option value="">Open a graph…</option>
          {graphs.map((g) => (
            <option key={g.id} value={g.id}>
              {(g.paper_title ?? 'Untitled').slice(0, 60)} · {new Date(g.created_at).toLocaleString()} · {g.n_nodes} nodes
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

        <label className="model-picker" title="Used for every model call you trigger from now on, in new and existing graphs.">
          <span className="model-picker-label">Model</span>
          <select value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => (
              <option key={m.alias} value={m.alias} disabled={!m.available}>
                {m.alias}{m.is_default ? ' (default)' : ''}{m.available ? '' : ' (no API key)'}
              </option>
            ))}
          </select>
        </label>

        {busy && <span className="busy">{busy}</span>}

        <span className="topbar-spacer" />

        {graph && (
          <>
            {!graph.selected_type && (
              <button className="btn btn-primary" onClick={() => void onChooseTypeLater()}>Choose paper type</button>
            )}
            <span className="usage" title={`Total for this graph, across all models used. Created with ${graph.model_alias}. ${graph.usage.input_tokens.toLocaleString()} input tokens (${graph.usage.cached_input_tokens.toLocaleString()} cached), ${graph.usage.output_tokens.toLocaleString()} output tokens`}>
              {graph.usage.calls} calls · ${graph.usage.cost_usd.toFixed(4)}
            </span>
            <label className="model-picker" title={LAYOUTS[layoutMode].hint}>
              <span className="model-picker-label">Layout</span>
              <select value={layoutMode} onChange={(e) => changeLayout(e.target.value as LayoutMode)}>
                {(Object.keys(LAYOUTS) as LayoutMode[]).map((m) => (
                  <option key={m} value={m} title={LAYOUTS[m].hint}>{LAYOUTS[m].label}</option>
                ))}
              </select>
            </label>
            {layoutMode === 'manual' && (
              <button className="btn" onClick={tidyUp} title="Arrange all cards as a mind map once">Tidy up</button>
            )}
            <button className="btn" onClick={() => setPdfTarget((t) => (t === null ? { page: 1, key: Date.now() } : null))}>
              {pdfTarget === null ? 'Show paper' : 'Hide paper'}
            </button>
            <button className="btn btn-danger" onClick={() => void onDeleteGraph()}>Delete graph</button>
          </>
        )}
      </header>

      <div className="workspace">
        <main className="canvas">
          {graph ? (
            <GraphUiContext.Provider value={ui}>
              <Tldraw
                key={graph.id}
                persistenceKey={`paperflow-${graph.id}`}
                shapeUtils={shapeUtils}
                onMount={(ed) => {
                  setEditor(ed)
                  if (import.meta.env.DEV) (window as unknown as { editor: Editor }).editor = ed // for debugging
                  const unguard = guardGraphShapes(ed, () =>
                    toast('Question boxes are removed with their Delete button, so the graph stays in sync.'),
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
              <span>{graph.paper.title ?? graph.paper.filename} · page {pdfTarget.page}</span>
              <button className="btn btn-small" onClick={() => setPdfTarget(null)}>Close</button>
            </div>
            <PdfPanel url={api.pdfUrl(graph.paper.id)} target={pdfTarget} />
          </aside>
        )}
      </div>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className="toast" onClick={() => setToasts((all) => all.filter((x) => x.id !== t.id))}>
            {t.text}
          </div>
        ))}
      </div>

      {dialogElement}
    </div>
  )
}

function EmptyState({ busy }: { busy: string | null }) {
  return (
    <div className="empty">
      <h2>Turn a research paper into a question graph</h2>
      <p>
        Upload a PDF with <strong>New graph from PDF</strong>. PaperFlow asks “What is this paper doing?”, adds
        starting questions for the paper’s type and answers them. Then you grow the graph yourself: use{' '}
        <strong>Suggest follow-ups</strong> on an answered box and <strong>Answer</strong> on the follow-ups you
        want to explore.
      </p>
      {busy && <p className="busy">{busy}</p>}
    </div>
  )
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

function setUrlGraph(id: string | null) {
  const url = new URL(window.location.href)
  if (id) url.searchParams.set('graph', id)
  else url.searchParams.delete('graph')
  window.history.replaceState(null, '', url)
}

const LAYOUTS: Record<LayoutMode, { label: string; hint: string }> = {
  mindmap: {
    label: 'Mind map',
    hint: 'Cards grow outward from the main card: left cards to the left or below, right cards to the right or below, centre cards below. Families stay apart and arrows never cross or hide behind cards.',
  },
  lanes: {
    label: 'Lanes',
    hint: 'Each starting question gets its own lane; follow-ups sit indented below their question. A tall lane opens a second column.',
  },
  tree: { label: 'Tree', hint: 'Re-arrange the whole tree after every change (boxes may move).' },
  manual: { label: 'Manual', hint: 'New boxes appear next to their parent; nothing else moves. Arrange boxes yourself.' },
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
