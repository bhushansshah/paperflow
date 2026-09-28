import { createShapeId, type Editor, type TLShape, type TLShapeId } from 'tldraw'
import type { GraphNode } from '../api'
import { NODE_WIDTH, layoutTree } from './layout'
import { PAPER_NODE, type PaperNodeShape } from './PaperNodeShape'

// Shapes owned by the graph (node boxes and the arrows between them) may only be
// removed by syncGraph; the user deletes nodes through the node's Delete button so
// the backend stays the source of truth.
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
 * Make the canvas match the graph: create/update/delete node boxes and parent→child
 * arrows. With autoLayout every node is (re)positioned; otherwise only new nodes are
 * placed, relative to their parent, and whatever the user arranged is left alone.
 */
export function syncGraph(
  editor: Editor,
  nodes: GraphNode[],
  heights: Map<string, number>,
  autoLayout: boolean,
): void {
  const layout = layoutTree(nodes, heights)
  const wanted = new Set(nodes.map((n) => n.id))
  const byId = new Map(nodes.map((n) => [n.id, n]))

  syncing = true
  try {
    editor.run(
      () => {
        const stale = editor.getCurrentPageShapes().filter((s) => {
          if (editor.isShapeOfType<PaperNodeShape>(s, PAPER_NODE)) return !wanted.has(s.props.nodeId)
          const edge = s.meta.paperflowEdge
          return typeof edge === 'string' && !wanted.has(edge)
        })
        if (stale.length) editor.deleteShapes(stale.map((s) => s.id))

        // Parents before children, so a new child can be placed relative to its parent.
        for (const node of [...nodes].sort((a, b) => a.depth - b.depth)) {
          const id = nodeShapeId(node.id)
          const h = heights.get(node.id) ?? 120
          const target = layout.get(node.id)!
          const existing = editor.getShape<PaperNodeShape>(id)
          if (!existing) {
            const pos = autoLayout ? target : placeNearParent(editor, node, layout, byId) ?? target
            editor.createShape<PaperNodeShape>({
              id, type: PAPER_NODE, x: pos.x, y: pos.y,
              props: { w: NODE_WIDTH, h, nodeId: node.id },
            })
          } else {
            const moved = autoLayout && (existing.x !== target.x || existing.y !== target.y)
            if (moved || existing.props.h !== h) {
              editor.updateShape<PaperNodeShape>({
                id, type: PAPER_NODE,
                ...(autoLayout ? target : {}),
                props: { ...existing.props, h },
              })
            }
          }
        }

        const newEdges: TLShapeId[] = []
        for (const node of nodes) {
          if (!node.parent_id) continue
          const id = edgeShapeId(node.id)
          if (editor.getShape(id)) continue
          createEdge(editor, id, nodeShapeId(node.parent_id), nodeShapeId(node.id), node.id)
          newEdges.push(id)
        }
        if (newEdges.length) editor.sendToBack(newEdges)
      },
      { history: 'ignore' },
    )
  } finally {
    syncing = false
  }
}

function placeNearParent(
  editor: Editor,
  node: GraphNode,
  layout: Map<string, { x: number; y: number }>,
  byId: Map<string, GraphNode>,
) {
  if (!node.parent_id || !byId.has(node.parent_id)) return null
  const parent = editor.getShape(nodeShapeId(node.parent_id))
  const lp = layout.get(node.parent_id)
  const lc = layout.get(node.id)
  if (!parent || !lp || !lc) return null
  return { x: parent.x + (lc.x - lp.x), y: parent.y + (lc.y - lp.y) }
}

function createEdge(editor: Editor, id: TLShapeId, fromId: TLShapeId, toId: TLShapeId, childNodeId: string) {
  editor.createShape({
    id,
    type: 'arrow',
    x: 0,
    y: 0,
    meta: { paperflowEdge: childNodeId },
    props: { kind: 'elbow', color: 'grey', size: 's', start: { x: 0, y: 0 }, end: { x: 1, y: 1 } },
  })
  editor.createBindings([
    {
      type: 'arrow', fromId: id, toId: fromId,
      props: { terminal: 'start', normalizedAnchor: { x: 1, y: 0.5 }, isExact: false, isPrecise: true, snap: 'none' },
    },
    {
      type: 'arrow', fromId: id, toId: toId,
      props: { terminal: 'end', normalizedAnchor: { x: 0, y: 0.5 }, isExact: false, isPrecise: true, snap: 'none' },
    },
  ])
}
