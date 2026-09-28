import type { GraphNode } from '../api'

export const NODE_WIDTH = 340
const H_GAP = 90 // between depth columns
const V_GAP = 28 // between sibling subtrees

export interface Point {
  x: number
  y: number
}

/**
 * Left-to-right tree layout: one column per depth, each node vertically centred on
 * the block of its children. Node heights vary (answers are up to ~120 words), so
 * each subtree reserves max(own height, children's total height).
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
  const span = new Map<string, number>()
  const measure = (n: GraphNode): number => {
    const kids = children.get(n.id) ?? []
    const kidsSpan = kids.reduce((sum, k) => sum + measure(k), 0) + V_GAP * Math.max(kids.length - 1, 0)
    const s = Math.max(height(n.id), kidsSpan)
    span.set(n.id, s)
    return s
  }

  const positions = new Map<string, Point>()
  const place = (n: GraphNode, top: number) => {
    const s = span.get(n.id)!
    positions.set(n.id, { x: n.depth * (NODE_WIDTH + H_GAP), y: top + (s - height(n.id)) / 2 })
    const kids = children.get(n.id) ?? []
    const kidsSpan = kids.reduce((sum, k) => sum + span.get(k.id)!, 0) + V_GAP * Math.max(kids.length - 1, 0)
    let y = top + (s - kidsSpan) / 2
    for (const k of kids) {
      place(k, y)
      y += span.get(k.id)! + V_GAP
    }
  }

  let top = 0
  for (const root of children.get(null) ?? []) {
    measure(root)
    place(root, top)
    top += span.get(root.id)! + V_GAP * 3
  }
  return positions
}
