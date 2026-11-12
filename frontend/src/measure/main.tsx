// Measures the rendered height of every node card in every look it takes while a graph grows
// (experiment D1). Driven by scripts/measure-heights.mjs through window.measureCards.
//
// Cards are rendered with the app's own NodeCard, styles and tldraw container, at the canvas
// width, so the heights equal what the canvas reports.
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import 'tldraw/tldraw.css'
import '../index.css'
import type { GraphNode, NodeAction } from '../api'
import { GraphUiContext, type GraphUi } from '../graph/context'
import { NODE_WIDTH } from '../graph/layout'
import { NodeCard } from '../graph/NodeCard'
import { edgePath } from '../graph/placement'

interface StateSpec {
  status: GraphNode['status']
  has_followups: boolean
  actions: NodeAction[]
  dots?: { id: string; question: string; status: GraphNode['status'] }[] // look CF: the follow-up dots
}

interface GraphRecord {
  slug: string
  headline: string | null
  nodes: (Omit<GraphNode, 'actions' | 'answer_outdated' | 'error'> & { states: Record<string, StateSpec> })[]
}

type Heights = Record<string, Record<string, Record<string, number>>> // slug -> node -> state -> px
type Rect = { x: number; y: number; w: number; h: number }
// slug -> node -> state -> action -> button rectangle, relative to the card's top-left corner
type Buttons = Record<string, Record<string, Record<string, Record<string, Rect>>>>

const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r(null)))

async function measureCards(graphs: GraphRecord[]): Promise<{ heights: Heights; buttons: Buttons }> {
  await document.fonts.ready
  const out: Heights = {}
  const buttonsOut: Buttons = {}
  for (const g of graphs) {
    const nodes = new Map<string, GraphNode>()
    const dotsOf = new Map<string, GraphNode[]>()
    const variants: { key: string; nodeId: string; state: string }[] = []
    for (const n of g.nodes) {
      for (const [state, s] of Object.entries(n.states)) {
        const key = `${n.id}|${state}`
        nodes.set(key, {
          id: key, parent_id: n.parent_id, depth: n.depth, position: n.position, question: n.question,
          origin: n.origin, status: s.status, answer: n.answer, answer_outdated: false,
          quotes: n.quotes, error: null, actions: s.actions,
        })
        // the follow-up dots of look CF, as unanswered children (the box then shows the first one)
        dotsOf.set(key, (s.dots ?? []).map((d, i) => ({
          id: `${key}|dot${i}`, parent_id: key, depth: n.depth + 1, position: i, question: d.question,
          origin: 'llm' as const, status: 'suggested' as const, answer: null, answer_outdated: false,
          quotes: [], error: null, actions: [],
        })))
        variants.push({ key, nodeId: n.id, state })
      }
    }
    const ui: GraphUi = {
      nodes, headline: g.headline, childrenOf: (id) => dotsOf.get(id) ?? [], pending: new Map(),
      highlight: null, hiddenBelow: () => 0, cardsBelow: () => 0, toggleCollapse: () => {}, editQuestion: () => {},
      runAction: () => {}, askQuestion: () => {}, openQuote: () => {}, focusNode: () => {}, reportHeight: () => {},
    }

    const host = document.getElementById('root')!
    host.innerHTML = ''
    const root = createRoot(host)
    flushSync(() =>
      root.render(
        <GraphUiContext.Provider value={ui}>
          {/* Same nesting as on the canvas: tldraw container > shape box of NODE_WIDTH > card */}
          <div className="tl-container tl-theme__light" style={{ position: 'relative', height: 'auto' }}>
            {variants.map((v) => (
              <div key={v.key} data-variant={v.key} style={{ position: 'relative', width: NODE_WIDTH, marginBottom: 8 }}>
                <NodeCard nodeId={v.key} />
              </div>
            ))}
          </div>
        </GraphUiContext.Provider>,
      ),
    )
    await nextFrame()
    await nextFrame()

    const heights: Record<string, Record<string, number>> = {}
    const buttons: Record<string, Record<string, Record<string, Rect>>> = {}
    for (const v of variants) {
      const card = host.querySelector<HTMLElement>(`[data-variant="${CSS.escape(v.key)}"] .node-card`)
      if (!card) throw new Error(`card ${v.key} did not render`)
      ;(heights[v.nodeId] ??= {})[v.state] = Math.ceil(card.offsetHeight) // as NodeCard reports it
      const c = card.getBoundingClientRect()
      const rects: Record<string, Rect> = {}
      for (const b of card.querySelectorAll<HTMLElement>('[data-action]')) {
        const r = b.getBoundingClientRect()
        rects[b.dataset.action!] = { x: r.left - c.left, y: r.top - c.top, w: r.width, h: r.height }
      }
      ;(buttons[v.nodeId] ??= {})[v.state] = rects
    }
    out[g.slug] = heights
    buttonsOut[g.slug] = buttons
    root.unmount()
  }
  return { heights: out, buttons: buttonsOut }
}

interface RenderSpec {
  graph: GraphRecord
  positions: Record<string, { x: number; y: number }>
  looks: Record<string, string>
  heights: Record<string, Record<string, number>>
  paths?: Record<string, { x: number; y: number }[]> // arrows as the layout routed them (else the shared rule)
  title: string
  scale: number
}

let figureRoot: ReturnType<typeof createRoot> | null = null

/** Draw a graph's cards at given canvas positions (for figures of layout snapshots). */
async function renderLayout({ graph, positions, looks, heights, paths, title, scale }: RenderSpec): Promise<void> {
  await document.fonts.ready
  const ids = Object.keys(positions)
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const h = (id: string) => heights[id][looks[id]]
  const minX = Math.min(...ids.map((i) => positions[i].x))
  const minY = Math.min(...ids.map((i) => positions[i].y))
  const maxX = Math.max(...ids.map((i) => positions[i].x + NODE_WIDTH))
  const maxY = Math.max(...ids.map((i) => positions[i].y + h(i)))
  const pad = 40
  const W = maxX - minX + 2 * pad
  const H = maxY - minY + 2 * pad
  const at = (id: string) => ({ x: positions[id].x - minX + pad, y: positions[id].y - minY + pad })

  const nodes = new Map<string, GraphNode>()
  const dotsOf = new Map<string, GraphNode[]>()
  for (const id of ids) {
    const n = byId.get(id)!
    const s = n.states[looks[id]]
    nodes.set(id, {
      id, parent_id: n.parent_id, depth: n.depth, position: n.position, question: n.question, origin: n.origin,
      status: s.status, answer: n.answer, answer_outdated: false, quotes: n.quotes, error: null, actions: s.actions,
    })
    // dots as they stand at the end: green for follow-ups that became cards
    dotsOf.set(id, (s.dots ?? []).map((d, i) => ({
      id: `${id}|dot${i}`, parent_id: id, depth: n.depth + 1, position: i, question: d.question, origin: 'llm' as const,
      status: d.status, answer: d.status === 'suggested' ? null : '', answer_outdated: false, quotes: [], error: null, actions: [],
    })))
  }
  const ui: GraphUi = {
    nodes, headline: graph.headline, childrenOf: (id) => dotsOf.get(id) ?? [], pending: new Map(),
    highlight: null, hiddenBelow: () => 0, cardsBelow: () => 0, toggleCollapse: () => {}, editQuestion: () => {},
      runAction: () => {}, askQuestion: () => {}, openQuote: () => {}, focusNode: () => {}, reportHeight: () => {},
  }
  const edges = ids.filter((id) => byId.get(id)!.parent_id && positions[byId.get(id)!.parent_id!]).map((id) => {
    // Same arrow geometry as the scorecard: from the side of the parent that faces the child.
    const pid = byId.get(id)!.parent_id!
    const shift = (p: { x: number; y: number }) => [p.x - minX + pad, p.y - minY + pad]
    const pts = paths?.[id]
      ? paths[id].map(shift)
      : edgePath({ ...at(pid), w: NODE_WIDTH, h: h(pid) }, { ...at(id), w: NODE_WIDTH, h: h(id) })
    return `M${pts.map(([x, y]) => `${x},${y}`).join(' L')}`
  })

  document.body.style.margin = '0'
  figureRoot ??= createRoot(document.getElementById('root')!)
  flushSync(() =>
    figureRoot!.render(
      <div id="figure" style={{ display: 'inline-block', background: '#fff', padding: 16, font: '600 26px system-ui' }}>
        <div style={{ marginBottom: 10 }}>{title}</div>
        <div style={{ width: W * scale, height: H * scale, position: 'relative', overflow: 'hidden', border: '1px solid #d0d7de' }}>
          <div style={{ width: W, height: H, transform: `scale(${scale})`, transformOrigin: 'top left', position: 'absolute' }}>
            <svg width={W} height={H} style={{ position: 'absolute', inset: 0 }}>
              <defs>
                <marker id="fig-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">
                  <path d="M0 0L10 5L0 10z" fill="#8c959f" />
                </marker>
              </defs>
              {edges.map((d, i) => <path key={i} d={d} fill="none" stroke="#8c959f" strokeWidth={2} markerEnd="url(#fig-arrow)" />)}
            </svg>
            <GraphUiContext.Provider value={ui}>
              <div className="tl-container tl-theme__light" style={{ position: 'absolute', inset: 0, background: 'transparent' }}>
                {ids.map((id) => (
                  <div key={id} style={{ position: 'absolute', left: at(id).x, top: at(id).y, width: NODE_WIDTH }}>
                    <NodeCard nodeId={id} />
                  </div>
                ))}
              </div>
            </GraphUiContext.Provider>
          </div>
        </div>
      </div>,
    ),
  )
  await nextFrame()
  await nextFrame()
}

declare global {
  interface Window {
    measureCards: typeof measureCards
    renderLayout: typeof renderLayout
    measureReady: boolean
  }
}
window.measureCards = measureCards
window.renderLayout = renderLayout
window.measureReady = true
