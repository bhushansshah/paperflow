import type { GraphNode } from '../api'

export const NODE_WIDTH = 340
const H_GAP = 40 // between neighbouring subtrees
const V_GAP = 60 // between a box's bottom edge and its children's top edge

export interface Point {
  x: number
  y: number
}

/**
 * Top-down tree layout: a box's children sit in one row below it, and the box is centred
 * horizontally over that row. Each subtree reserves the width max(box width, children's
 * total width), so subtrees never overlap. Children start just below their own parent
 * (parent's bottom + V_GAP): box heights vary a lot (an unanswered box is ~120 px, an
 * answered one ~400 px), so cousins at the same depth need not share a row.
 */
export function layoutTree(nodes: GraphNode[], heights: Map<string, number>): Map<string, Point> {
  const children = new Map<string | null, GraphNode[]>()
  for (const n of nodes) {
    const list = children.get(n.parent_id) ?? []
    list.push(n)
    children.set(n.parent_id, list)
  }
  for (const list of children.values()) list.sort((a, b) => a.position - b.position)

  const height = (id: string) => heights.get(id) ?? 120
  const span = new Map<string, number>() // width reserved by each subtree
  const rowWidth = (kids: GraphNode[]) =>
    kids.reduce((sum, k) => sum + span.get(k.id)!, 0) + H_GAP * Math.max(kids.length - 1, 0)
  const measure = (n: GraphNode): number => {
    const kids = children.get(n.id) ?? []
    kids.forEach(measure)
    const s = Math.max(NODE_WIDTH, rowWidth(kids))
    span.set(n.id, s)
    return s
  }

  const positions = new Map<string, Point>()
  const place = (n: GraphNode, left: number, top: number) => {
    const s = span.get(n.id)!
    positions.set(n.id, { x: left + (s - NODE_WIDTH) / 2, y: top })
    const kids = children.get(n.id) ?? []
    let x = left + (s - rowWidth(kids)) / 2
    const childTop = top + height(n.id) + V_GAP
    for (const k of kids) {
      place(k, x, childTop)
      x += span.get(k.id)! + H_GAP
    }
  }

  let left = 0
  for (const root of children.get(null) ?? []) {
    measure(root)
    place(root, left, 0)
    left += span.get(root.id)! + H_GAP * 3
  }
  return positions
}

/**
 * Placement of a new box when auto-layout is off: it keeps the offset to its parent that
 * `layoutTree` would give it, but relative to where the parent currently is (the user may
 * have moved it). Existing boxes are not touched. Returns null if the box has no placed parent.
 */
export function placeNearParent(node: GraphNode, layout: Map<string, Point>, parentPos: Point | undefined): Point | null {
  if (!node.parent_id || !parentPos) return null
  const lp = layout.get(node.parent_id)
  const lc = layout.get(node.id)
  if (!lp || !lc) return null
  return { x: parentPos.x + (lc.x - lp.x), y: parentPos.y + (lc.y - lp.y) }
}
