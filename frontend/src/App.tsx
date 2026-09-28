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
import { GraphUiContext, type GraphUi } from './graph/context'
import { PaperNodeShapeUtil } from './graph/PaperNodeShape'
import { guardGraphShapes, syncGraph } from './graph/sync'

const shapeUtils = [PaperNodeShapeUtil]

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
  const [pdfPage, setPdfPage] = useState<number | null>(null)
  const [autoLayout, setAutoLayout] = useState(() => readPref('autoLayout', true))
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
      setPdfPage(null)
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
    syncGraph(editor, graph.nodes, heights, autoLayout)
    // Fit the view once per graph, after every box has reported its height and the
    // heights have stopped changing (fonts and text wrapping settle over a few frames).
    if (fittedGraph.current === graph.id || !graph.nodes.every((n) => heights.has(n.id))) return
    const graphId = graph.id
    const timer = setTimeout(() => {
      fittedGraph.current = graphId
      editor.zoomToFit({ animation: { duration: 250 } })
    }, 300)
    return () => clearTimeout(timer)
  }, [editor, graph, heights, autoLayout])

  const tidyUp = () => {
    if (editor && graph) syncGraph(editor, graph.nodes, heights, true)
  }

  // --- graph creation -------------------------------------------------------------

  const answerSeeds = useCallback(
    (g: Graph) => {
      const seeds = g.nodes.filter((n) => n.origin === 'template' && n.status === 'suggested')
      return Promise.all(seeds.map((n) => withPending(n.id, 'Answering…', () => api.answer(n.id))))
    },
    [withPending],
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
        const started = await api.startGraph(g.id, choice)
        setGraph(started)
        return started
      } catch (err) {
        toast(errorText(err))
        return null
      }
    },
    [dialogs, toast],
  )

  const onUpload = async (file: File) => {
    try {
      setBusy('Reading the paper…')
      const paper = await api.uploadPaper(file)
      setBusy('Asking: “What is this paper doing?”…')
      let g: Graph | null = await api.createGraph(paper.id, model || undefined)
      setGraph(g)
      setUrlGraph(g.id)
      setPdfPage(null)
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
          if (await confirmReplace(node, below)) await withPending(node.id, 'Answering…', () => api.answer(node.id))
          return
        case 'regenerate':
          if (await confirmReplace(node, below))
            await withPending(node.id, 'Regenerating…', () => api.answer(node.id, true))
          return
        case 'followups':
          await withPending(node.id, 'Suggesting follow-ups…', () => api.followups(node.id))
          return
        case 'ask': {
          const question = await dialogs.prompt({
            title: 'Ask your own question',
            message: <>It will be added under “{node.question}” and answered from the paper.</>,
            placeholder: 'e.g. Did they only evaluate on AgentDojo?',
            confirmLabel: 'Ask',
          })
          if (question) await withPending(node.id, 'Answering your question…', () => api.ask(node.id, question))
          return
        }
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
    [applyChange, confirmReplace, descendants, dialogs, toast, withPending],
  )

  const reportHeight = useCallback((nodeId: string, height: number) => {
    if (height <= 0) return // hidden element; keep the last real measurement
    setHeights((prev) => (prev.get(nodeId) === height ? prev : new Map(prev).set(nodeId, height)))
  }, [])

  const ui: GraphUi = useMemo(() => {
    const nodes = new Map((graph?.nodes ?? []).map((n) => [n.id, n]))
    const counts = new Map<string, number>()
    for (const n of graph?.nodes ?? []) if (n.parent_id) counts.set(n.parent_id, (counts.get(n.parent_id) ?? 0) + 1)
    return {
      nodes,
      headline: graph?.headline ?? null,
      childCount: (id) => counts.get(id) ?? 0,
      pending,
      runAction: (node, action) => void runAction(node, action),
      openPdfPage: setPdfPage,
      reportHeight,
    }
  }, [graph, pending, runAction, reportHeight])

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

        <select value={model} onChange={(e) => setModel(e.target.value)} title="Model for new graphs">
          {models.map((m) => (
            <option key={m.alias} value={m.alias} disabled={!m.available}>
              {m.alias}{m.is_default ? ' (default)' : ''}{m.available ? '' : ' (no API key)'}
            </option>
          ))}
        </select>

        {busy && <span className="busy">{busy}</span>}

        <span className="topbar-spacer" />

        {graph && (
          <>
            {!graph.selected_type && (
              <button className="btn btn-primary" onClick={() => void onChooseTypeLater()}>Choose paper type</button>
            )}
            <span className="usage" title={`${graph.usage.input_tokens.toLocaleString()} input tokens (${graph.usage.cached_input_tokens.toLocaleString()} cached), ${graph.usage.output_tokens.toLocaleString()} output tokens`}>
              {graph.model_alias} · {graph.usage.calls} calls · ${graph.usage.cost_usd.toFixed(4)}
            </span>
            <label className="toggle" title="Re-arrange the tree automatically whenever it changes">
              <input
                type="checkbox"
                checked={autoLayout}
                onChange={(e) => {
                  setAutoLayout(e.target.checked)
                  writePref('autoLayout', e.target.checked)
                }}
              />
              Auto-layout
            </label>
            {!autoLayout && <button className="btn" onClick={tidyUp}>Tidy up</button>}
            <button className="btn" onClick={() => setPdfPage((p) => (p === null ? 1 : null))}>
              {pdfPage === null ? 'Show paper' : 'Hide paper'}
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
                  return () => {
                    unguard()
                    setEditor(null)
                  }
                }}
              />
            </GraphUiContext.Provider>
          ) : (
            <EmptyState busy={busy} />
          )}
        </main>

        {graph && pdfPage !== null && (
          <aside className="pdf-panel">
            <div className="pdf-header">
              <span>{graph.paper.title ?? graph.paper.filename} · page {pdfPage}</span>
              <button className="btn btn-small" onClick={() => setPdfPage(null)}>Close</button>
            </div>
            <iframe
              key={`${graph.paper.id}-${pdfPage}`}
              title="Paper"
              src={`${api.pdfUrl(graph.paper.id)}#page=${pdfPage}`}
            />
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

function readPref(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(`paperflow.${key}`)
    return v === null ? fallback : v === 'true'
  } catch {
    return fallback
  }
}

function writePref(key: string, value: boolean) {
  try {
    localStorage.setItem(`paperflow.${key}`, String(value))
  } catch {
    // storage unavailable; the preference just won't persist
  }
}
