import { createShapeId, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import type { GraphNode } from '../api'
import { isCard } from './context'
import { PAPER_EDGE, type PaperEdgeShape } from './EdgeShape'
import { NODE_WIDTH, layoutTree, placeNearParent, type Point } from './layout'
import { layoutMindMap, routeEdges, type MindState, type Rect, type Side } from './mindmap'
import { edgePath, layoutLanes } from './placement'
import { PAPER_NODE, type PaperNodeShape } from './PaperNodeShape'

// Shapes owned by the graph (cards and the arrows between them) may only be removed by
// syncGraph; the user deletes questions through the card's Delete button so the backend stays
// the source of truth.
let syncing = false

export const nodeShapeId = (nodeId: string): TLShapeId => createShapeId(`node-${nodeId}`)
const edgeShapeId = (childId: string): TLShapeId => createShapeId(`edge-${childId}`)

function isGraphShape(shape: TLShape): boolean {
  return shape.type === PAPER_NODE || typeof shape.meta.paperflowEdge === 'string'
}

/** Block deleting graph shapes with the keyboard/eraser. Returns the unregister function. */
export function guardGraphShapes(editor: Editor, onBlocked: () => void): () => void {
  return editor.sideEffects.registerBeforeDeleteHandler('shape', (shape) => {
    if (syncing || !isGraphShape(shape)) return
    onBlocked()
    return false
  })
}

/**
 * How cards are arranged (experiment D1):
 *   mindmap  cards grow outward from the main card, by the side rules in mindmap.ts (layout C3)
 *   lanes    each starting question owns a lane; its branch is an indented outline (layout C2)
 *   tree     the whole tree is re-laid out after every change (layout A)
 *   manual   new cards go next to their parent once; the user arranges the rest (layout B)
 */
export type LayoutMode = 'mindmap' | 'lanes' | 'tree' | 'manual'

/** What the incremental layouts placed last time (kept unless they decide to move it). */
export interface LayoutMemory {
  graphId: string | null
  lanes: Map<string, Point> | null
  mind: MindState | null
}

const PARKING: Point = { x: -100000, y: -100000 }

// Last synced graph, so arrows can be re-routed while the user drags cards (manual mode).
let routing: { parentOf: Map<string, string | null>; sides: Map<string, Side> | null } = { parentOf: new Map(), sides: null }

/**
 * Make the canvas match the graph: one card per answered question (unanswered follow-ups are
 * dots inside their parent's card) and one arrow per card. In "manual" mode only new cards are
 * placed, relative to their parent, and whatever the user arranged is left alone.
 */
export function syncGraph(
  editor: Editor,
  nodes: GraphNode[],
  heights: Map<string, number>,
  mode: LayoutMode,
  memory: LayoutMemory,
): void {
  const cards = nodes.filter(isCard)
  const tree = layoutTree(cards, heights)
  let layout = tree
  if (mode === 'mindmap') {
    memory.mind = layoutMindMap(cards, heights, memory.mind ?? { positions: new Map(), sides: new Map() })
    layout = memory.mind.positions
  } else {
    memory.mind = null
  }
  if (mode === 'lanes') {
    layout = layoutLanes(cards, heights, memory.lanes ?? new Map())
    memory.lanes = layout
  } else {
    memory.lanes = null
  }
  const autoLayout = mode !== 'manual'
  const wanted = new Set(cards.map((n) => n.id))
  const byId = new Map(cards.map((n) => [n.id, n]))
  routing = { parentOf: new Map(cards.map((n) => [n.id, n.parent_id])), sides: memory.mind?.sides ?? null }

  syncing = true
  try {
    editor.run(
      () => {
        const stale = editor.getCurrentPageShapes().filter((s) => {
          if (editor.isShapeOfType<PaperNodeShape>(s, PAPER_NODE)) return !wanted.has(s.props.nodeId)
          const edge = s.meta.paperflowEdge
          // arrows of questions that are no longer cards, and tldraw arrows from older versions
          return typeof edge === 'string' && (!wanted.has(edge) || s.type !== PAPER_EDGE)
        })
        if (stale.length) editor.deleteShapes(stale.map((s) => s.id))

        // Parents before children, so a new child can be placed relative to its parent.
        for (const node of [...cards].sort((a, b) => a.depth - b.depth)) {
          const id = nodeShapeId(node.id)
          const h = heights.get(node.id) ?? 120
          // The mind map places a card once it is measured; until then it waits, invisible, off to the side.
          const target = layout.get(node.id) ?? PARKING
          const existing = editor.getShape<PaperNodeShape>(id)
          const opacity = target === PARKING ? 0 : 1
          if (!existing) {
            const pos = autoLayout ? target : placeNewNode(editor, node, tree, byId) ?? target
            editor.createShape<PaperNodeShape>({
              id, type: PAPER_NODE, x: pos.x, y: pos.y, opacity,
              props: { w: NODE_WIDTH, h, nodeId: node.id },
            })
          } else {
            const moved = autoLayout && (existing.x !== target.x || existing.y !== target.y)
            if (moved || existing.props.h !== h || existing.opacity !== opacity) {
              editor.updateShape<PaperNodeShape>({
                id, type: PAPER_NODE, opacity,
                ...(autoLayout ? target : {}),
                props: { ...existing.props, h },
              })
            }
          }
        }
        drawEdges(editor)
      },
      { history: 'ignore', ignoreShapeLock: true },
    )
  } finally {
    syncing = false
  }
}

/** Re-route arrows whenever the user moves a card. Returns the unregister function. */
export function rerouteOnMove(editor: Editor): () => void {
  return editor.sideEffects.registerAfterChangeHandler('shape', (prev, next) => {
    if (syncing || next.type !== PAPER_NODE || (prev.x === next.x && prev.y === next.y)) return
    syncing = true
    try {
      editor.run(() => drawEdges(editor), { history: 'ignore', ignoreShapeLock: true })
    } finally {
      syncing = false
    }
  })
}

/** Create or update one arrow per card, along its route. */
function drawEdges(editor: Editor) {
  const rects = new Map<string, Rect>()
  for (const s of editor.getCurrentPageShapes()) {
    if (editor.isShapeOfType<PaperNodeShape>(s, PAPER_NODE) && s.x !== PARKING.x) {
      rects.set(s.props.nodeId, { x: s.x, y: s.y, w: s.props.w, h: s.props.h })
    }
  }
  // Mind map: separate connection points and lanes per arrow. Other layouts: one arrow rule.
  const routes = routing.sides
    ? routeEdges(rects, routing.parentOf, routing.sides)
    : new Map([...rects].flatMap(([id, c]) => {
      const pid = routing.parentOf.get(id)
      if (!pid || !rects.has(pid)) return []
      return [[id, edgePath(rects.get(pid)!, c).map(([x, y]) => ({ x, y }))] as [string, Point[]]]
    }))

  const created: TLShapeId[] = []
  for (const [child, points] of routes) {
    const id = edgeShapeId(child)
    const existing = editor.getShape<PaperEdgeShape>(id)
    if (!existing) {
      editor.createShape<PaperEdgeShape>({
        id, type: PAPER_EDGE, x: 0, y: 0, isLocked: true, meta: { paperflowEdge: child }, props: { points },
      })
      created.push(id)
    } else if (JSON.stringify(existing.props.points) !== JSON.stringify(points)) {
      editor.updateShape<PaperEdgeShape>({ id, type: PAPER_EDGE, props: { points } })
    }
  }
  if (created.length) editor.sendToBack(created)
}

function placeNewNode(
  editor: Editor,
  node: GraphNode,
  layout: Map<string, { x: number; y: number }>,
  byId: Map<string, GraphNode>,
) {
  if (!node.parent_id || !byId.has(node.parent_id)) return null
  const parent = editor.getShape(nodeShapeId(node.parent_id))
  return placeNearParent(node, layout, parent ? { x: parent.x, y: parent.y } : undefined)
}
