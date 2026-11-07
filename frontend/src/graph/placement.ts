// Layout C ("place nearby"): put new boxes in free space close to their parent instead of
// re-laying out the whole tree (A) or dropping them blindly under the parent (B).
//
// When boxes appear, each gets a spot to the right of, to the left of, or below its parent
// (never above), on a grid aligned with the parent. Spots are scored with penalties for what
// makes a graph hard to read: crossing arrows, arrows running behind boxes, boxes from another
// branch inside a family, long arrows, growing the graph, mouse distance (Fitts) and siblings
// out of reading order. If the good spots are taken, blocking boxes may be nudged down (with
// their children), at a cost per pixel moved. Boxes that grow (an answer arrives) push the boxes
// they now cover down just enough.
//
// Everything is in canvas pixels. Pure function: the app and experiment D1 call the same code.
import type { GraphNode } from '../api'
import { NODE_WIDTH, type Point } from './layout'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export const C_GAP_X = 40 // between boxes side by side
export const C_GAP_Y = 60 // between a box and the box below it
const CLEAR = 16 // boxes closer than this count as colliding
const COLUMNS = 4 // grid columns tried on each side of the parent
const BEAM = 6 // partial arrangements kept while placing one click's boxes
const MAX_PUSHES = 400

/** Penalties (cost units). Overlap is never allowed and has no weight. */
export const DEFAULT_WEIGHTS = {
  crossing: 500, // per pair of crossing arrows
  behind: 400, // per arrow running behind a box
  intruder: 300, // per box of another branch inside a family's area
  arrowPx: 1, // per px of arrow length
  movePx: 0.5, // per px an existing box is pushed
  grow: 400, // per screen of extra graph width or height (1440 x 850 px)
  fittsBit: 20, // per bit of pointing difficulty from the parent's button to the new box
  order: 50, // per sibling placed before an earlier sibling in reading order
  side: 0, // for placing a child beside its parent instead of below it
}
export type Weights = typeof DEFAULT_WEIGHTS

/**
 * Positions for all `nodes`. Boxes in `prev` keep their position unless a box that grew pushes
 * them down; boxes not in `prev` are new and get placed. `heights` are the measured box heights.
 */
export function layoutNearby(
  nodes: GraphNode[],
  heights: Map<string, number>,
  prev: Map<string, Point>,
  weights: Weights = DEFAULT_WEIGHTS,
  { reserveUnanswered = 0 }: { reserveUnanswered?: number } = {},
): Map<string, Point> {
  const g = new GraphInfo(nodes)
  // With reserveUnanswered > 0, an unanswered box is treated as that tall, so the space its
  // answer will need stays free (option "reserve room"); 0 = use the measured size only.
  const unanswered = new Set(nodes.filter((n) => n.status === 'suggested').map((n) => n.id))
  const h = (id: string) => {
    const measured = heights.get(id) ?? 120
    return unanswered.has(id) ? Math.max(measured, reserveUnanswered) : measured
  }
  let rects = new Map<string, Rect>()
  for (const n of nodes) {
    const p = prev.get(n.id)
    if (p) rects.set(n.id, { x: p.x, y: p.y, w: NODE_WIDTH, h: h(n.id) })
  }
  // Boxes that grew since last time push what they now cover down.
  rects = pushApart(rects, g, new Set()) ?? rects

  // New boxes, parents first, one click (= one parent) at a time, in question order.
  const fresh = nodes.filter((n) => !rects.has(n.id)).sort((a, b) => a.depth - b.depth || a.position - b.position)
  const groups = new Map<string | null, GraphNode[]>()
  for (const n of fresh) groups.set(n.parent_id, [...(groups.get(n.parent_id) ?? []), n])
  for (const [parent, group] of groups) {
    if (parent === null || !rects.has(parent)) {
      for (const n of group) rects.set(n.id, { ...belowEverything(rects, 0), w: NODE_WIDTH, h: h(n.id) })
      continue
    }
    rects = placeGroup(rects, g, parent, group.map((n) => n.id), h, weights)
  }
  return new Map([...rects].map(([id, r]) => [id, { x: r.x, y: r.y }]))
}

// --- layout C2: branch lanes ----------------------------------------------------------------------

export const LANE_INDENT = 24 // each level deeper sits this much further right inside its lane
export const LANE_GAP = 40 // between lanes
export const STACK_GAP = 28 // between boxes stacked in a lane
const ROOT_GAP = 60 // between the root and the row of lane heads
const MAX_INDENT = 100 // a child this little to the right of its parent counts as indented (outline arrow)

export const TALL_LANE = 2 * 850 // px: a lane taller than this (as one column) opens a second column

/**
 * Layout C2 ("branch lanes"). The root is on top; each of its children heads a vertical lane
 * holding its whole branch as an indented outline (children below their parent, one indent
 * further right, in question order). Arrows run down free strips beside the boxes, so they never
 * pass behind a box; branches never share a lane, so families never mix or cross.
 *
 * "Right only if required": a lane that would be taller than `tallLane` gets a second column
 * to its right, and new sub-branches (children of the lane's head, with everything below them)
 * go to the shorter column. A sub-branch stays in the column it was first placed in (read from
 * `prev`), so existing boxes do not hop between columns.
 *
 * Lane columns have a fixed width (room for every depth up to `maxDepth`), so a change in one
 * branch only moves boxes further down the same lane, plus the lanes to its right once if it
 * opens its second column. With reserveUnanswered > 0 an unanswered box keeps that much room.
 */
export function layoutLanes(
  nodes: GraphNode[],
  heights: Map<string, number>,
  prev: Map<string, Point> = new Map(),
  { reserveUnanswered = 0, maxDepth = 6, tallLane = TALL_LANE }:
    { reserveUnanswered?: number; maxDepth?: number; tallLane?: number } = {},
): Map<string, Point> {
  const children = new Map<string | null, GraphNode[]>()
  for (const n of nodes) children.set(n.parent_id, [...(children.get(n.parent_id) ?? []), n])
  for (const list of children.values()) list.sort((a, b) => a.position - b.position)
  const unanswered = new Set(nodes.filter((n) => n.status === 'suggested').map((n) => n.id))
  const h = (id: string) => {
    const measured = heights.get(id) ?? 120
    return unanswered.has(id) ? Math.max(measured, reserveUnanswered) : measured
  }
  const stackHeight = (n: GraphNode): number =>
    h(n.id) + STACK_GAP + (children.get(n.id) ?? []).reduce((s, c) => s + stackHeight(c), 0)
  const colWidth = NODE_WIDTH + LANE_INDENT * Math.max(0, maxDepth - 1)
  const colOffset = colWidth + LANE_GAP // second column's left edge, relative to the lane

  const positions = new Map<string, Point>()
  let left = 0
  for (const root of children.get(null) ?? []) {
    const top = h(root.id) + ROOT_GAP
    const headXs: number[] = []
    let x0 = left
    for (const head of children.get(root.id) ?? []) {
      const blocks = children.get(head.id) ?? []
      // Column of each sub-branch: where it already is, else the shorter column (if two).
      const ph = prev.get(head.id)
      const prevCol = (b: GraphNode) => {
        const pb = prev.get(b.id)
        return pb && ph ? (pb.x - ph.x >= colOffset - 1 ? 1 : 0) : null
      }
      const wasTwo = blocks.some((b) => prevCol(b) === 1)
      const oneColumn = h(head.id) + STACK_GAP + blocks.reduce((s, b) => s + stackHeight(b), 0)
      const cols = wasTwo || oneColumn > tallLane ? 2 : 1
      const colOf = new Map<string, number>()
      if (cols === 2 && !wasTwo) {
        // The lane opens its second column now: split it once, in question order, into two
        // columns of about equal height (first sub-branches left, later ones right).
        const hs = blocks.map(stackHeight)
        const total = hs.reduce((a, b) => a + b, 0)
        let best = blocks.length, bestTop = Infinity, acc = 0
        for (let k = 0; k <= blocks.length; k++) {
          const tallest = Math.max(acc, total - acc)
          if (tallest < bestTop) [best, bestTop] = [k, tallest]
          if (k < blocks.length) acc += hs[k]
        }
        blocks.forEach((b, i) => colOf.set(b.id, i < best ? 0 : 1))
      } else {
        // Sub-branches stay where they were; new ones go to the last column (reading order).
        for (const b of blocks) colOf.set(b.id, cols === 1 ? 0 : (prevCol(b) ?? 1))
      }

      positions.set(head.id, { x: x0, y: top })
      headXs.push(x0)
      const colY = [top + h(head.id) + STACK_GAP, top + h(head.id) + STACK_GAP]
      for (const b of blocks) {
        const c = colOf.get(b.id)!
        const bx = x0 + (c === 1 ? colOffset : LANE_INDENT)
        const visit = (n: GraphNode) => {
          positions.set(n.id, { x: bx + (n.depth - b.depth) * LANE_INDENT, y: colY[c] })
          colY[c] += h(n.id) + STACK_GAP
          for (const k of children.get(n.id) ?? []) visit(k)
        }
        visit(b)
      }
      x0 += colWidth + (cols - 1) * colOffset + LANE_GAP
    }
    const mid = headXs.length ? (headXs[0] + headXs[headXs.length - 1]) / 2 : left
    positions.set(root.id, { x: mid, y: 0 })
    left = Math.max(x0, left + NODE_WIDTH) + LANE_GAP * 2
  }
  return positions
}

// --- placing one click's boxes ------------------------------------------------------------------

interface State {
  rects: Map<string, Rect>
  cost: number
}

function placeGroup(
  rects: Map<string, Rect>, g: GraphInfo, parent: string, ids: string[], h: (id: string) => number, w: Weights,
): Map<string, Rect> {
  let states: State[] = [{ rects, cost: 0 }]
  ids.forEach((id, i) => {
    const next: State[] = []
    for (const s of states) {
      const base = fullCost(s.rects, g, w)
      for (const spot of candidateSpots(s.rects, parent, h(id))) {
        const box = { ...spot, w: NODE_WIDTH, h: h(id) }
        const p = s.rects.get(parent)!
        const order = w.order * ids.slice(0, i).filter((sib) => readsBefore(box, s.rects.get(sib)!)).length +
          (box.y < p.y + p.h ? w.side : 0)
        if (isFree(s.rects, box)) {
          const after = new Map(s.rects).set(id, box)
          next.push({ rects: after, cost: s.cost + addedCost(s.rects, g, id, box, parent, w) + order })
        } else if (spot.nudge) {
          const pushed = pushApart(new Map(s.rects).set(id, box), g, new Set([id]))
          if (!pushed) continue
          const moved = [...s.rects.keys()].reduce((sum, k) =>
            sum + Math.hypot(pushed.get(k)!.x - s.rects.get(k)!.x, pushed.get(k)!.y - s.rects.get(k)!.y), 0)
          next.push({ rects: pushed, cost: s.cost + fullCost(pushed, g, w) - base + w.movePx * moved + order })
        }
      }
    }
    // Always possible: below everything in the parent's column.
    if (!next.length) {
      for (const s of states) {
        const p = s.rects.get(parent)!
        const box = { ...belowEverything(s.rects, p.x), w: NODE_WIDTH, h: h(id) }
        next.push({ rects: new Map(s.rects).set(id, box), cost: s.cost + addedCost(s.rects, g, id, box, parent, w) })
      }
    }
    next.sort((a, b) => a.cost - b.cost)
    states = next.slice(0, BEAM)
  })
  return states[0].rects
}

/** Grid spots around the parent: beside it (top-aligned), below it, or below a box in a column. */
function candidateSpots(rects: Map<string, Rect>, parent: string, height: number) {
  const p = rects.get(parent)!
  const spots: (Point & { nudge: boolean })[] = []
  const seen = new Set<string>()
  const add = (x: number, y: number, nudge = false) => {
    if (y < p.y) return // never above the parent
    const key = `${Math.round(x)},${Math.round(y)}`
    if (seen.has(key)) return
    seen.add(key)
    spots.push({ x, y, nudge })
  }
  const below = p.y + p.h + C_GAP_Y
  // The spots right next to the parent may push blockers down; the rest must be free.
  add(p.x, below, true)
  add(p.x + NODE_WIDTH + C_GAP_X, p.y, true)
  add(p.x - NODE_WIDTH - C_GAP_X, p.y, true)
  add(p.x + NODE_WIDTH + C_GAP_X, below, true)
  add(p.x - NODE_WIDTH - C_GAP_X, below, true)
  for (let k = -COLUMNS; k <= COLUMNS; k++) {
    const x = p.x + k * (NODE_WIDTH + C_GAP_X)
    if (k !== 0) add(x, p.y)
    add(x, below)
    for (const r of rects.values()) {
      if (r.x < x + NODE_WIDTH && x < r.x + r.w && r.y + r.h + C_GAP_Y >= p.y) add(x, r.y + r.h + C_GAP_Y)
    }
  }
  void height
  return spots
}

function belowEverything(rects: Map<string, Rect>, x: number): Point {
  const bottom = Math.max(-C_GAP_Y, ...[...rects.values()].map((r) => r.y + r.h))
  return { x, y: bottom + C_GAP_Y }
}

const readsBefore = (a: Rect, b: Rect) => a.y < b.y - 1 || (Math.abs(a.y - b.y) <= 1 && a.x < b.x)

const collide = (a: Rect, b: Rect) =>
  a.x < b.x + b.w + CLEAR && b.x < a.x + a.w + CLEAR && a.y < b.y + b.h + CLEAR && b.y < a.y + a.h + CLEAR

const isFree = (rects: Map<string, Rect>, box: Rect) => ![...rects.values()].some((r) => collide(r, box))

/**
 * Resolve collisions by pushing boxes down (each with its whole subtree). Of two colliding boxes
 * the lower one moves, never a box in `fixed`. Returns null if that is impossible.
 */
function pushApart(rects: Map<string, Rect>, g: GraphInfo, fixed: Set<string>): Map<string, Rect> | null {
  const out = new Map([...rects].map(([id, r]) => [id, { ...r }]))
  for (let step = 0; step < MAX_PUSHES; step++) {
    let pair: [string, string] | null = null
    const ids = [...out.keys()]
    outer: for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        if (collide(out.get(ids[i])!, out.get(ids[j])!)) {
          pair = [ids[i], ids[j]]
          break outer
        }
      }
    }
    if (!pair) return out
    let [a, b] = pair
    const ra = out.get(a)!, rb = out.get(b)!
    // b is the one to move: the lower one, else the descendant, else the later one.
    if (ra.y > rb.y || (ra.y === rb.y && g.isAncestor(b, a))) [a, b] = [b, a]
    if (fixed.has(b)) [a, b] = [b, a]
    const sub = g.subtree(b).filter((id) => out.has(id))
    if (sub.some((id) => fixed.has(id))) return null
    const dy = out.get(a)!.y + out.get(a)!.h + CLEAR - out.get(b)!.y
    if (dy <= 0) return null // cannot be resolved by pushing down
    for (const id of sub) out.get(id)!.y += dy
  }
  return null
}

// --- cost ---------------------------------------------------------------------------------------

/** Cost of adding `box` (child of `parent`) to a layout that does not contain it yet. */
function addedCost(rects: Map<string, Rect>, g: GraphInfo, id: string, box: Rect, parent: string, w: Weights): number {
  const p = rects.get(parent)!
  const path = edgePath(p, box)
  const segs = segments(path)
  let crossings = 0, behind = 0
  for (const [cid, cr] of rects) {
    const pid = g.parentOf.get(cid)
    if (!pid || !rects.has(pid)) continue
    if (pid !== parent && cid !== parent) {
      const other = segments(edgePath(rects.get(pid)!, cr))
      if (segs.some((s) => other.some((t) => segmentsMeet(s, t)))) crossings++
    }
    // an existing arrow now running behind the new box
    if (segments(edgePath(rects.get(pid)!, cr)).some((s) => segmentHitsRect(s, box))) behind++
  }
  for (const [oid, r] of rects) if (oid !== parent && segs.some((s) => segmentHitsRect(s, r))) behind++

  const after = new Map(rects).set(id, box)
  const intruders = countIntruders(after, g) - countIntruders(rects, g)
  const [w0, h0] = size(rects)
  const [w1, h1] = size(after)
  const grow = (w1 - w0) / 1440 + (h1 - h0) / 850
  return w.crossing * crossings + w.behind * behind + w.intruder * intruders + w.arrowPx * pathLength(path) +
    w.grow * grow + w.fittsBit * fittsBits(p, box)
}

/** Cost of a whole layout (used when boxes were pushed, so many arrows changed). */
function fullCost(rects: Map<string, Rect>, g: GraphInfo, w: Weights): number {
  const edges: { child: string; parent: string; segs: Seg[]; len: number }[] = []
  for (const [cid, cr] of rects) {
    const pid = g.parentOf.get(cid)
    if (!pid || !rects.has(pid)) continue
    const path = edgePath(rects.get(pid)!, cr)
    edges.push({ child: cid, parent: pid, segs: segments(path), len: pathLength(path) })
  }
  let crossings = 0, behind = 0, arrows = 0
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i]
    arrows += e.len
    for (let j = i + 1; j < edges.length; j++) {
      const f = edges[j]
      if (e.parent === f.parent || e.child === f.parent || f.child === e.parent) continue
      if (e.segs.some((s) => f.segs.some((t) => segmentsMeet(s, t)))) crossings++
    }
    for (const [oid, r] of rects) if (oid !== e.parent && oid !== e.child && e.segs.some((s) => segmentHitsRect(s, r))) behind++
  }
  const [sw, sh] = size(rects)
  return w.crossing * crossings + w.behind * behind + w.intruder * countIntruders(rects, g) + w.arrowPx * arrows +
    w.grow * (sw / 1440 + sh / 850)
}

function countIntruders(rects: Map<string, Rect>, g: GraphInfo): number {
  let n = 0
  const fams = new Map<string, Rect[]>()
  for (const [id, r] of rects) {
    const p = g.parentOf.get(id)
    if (p && rects.has(p)) fams.set(p, [...(fams.get(p) ?? [rects.get(p)!]), r])
  }
  for (const [p, fam] of fams) {
    const x0 = Math.min(...fam.map((r) => r.x)), y0 = Math.min(...fam.map((r) => r.y))
    const x1 = Math.max(...fam.map((r) => r.x + r.w)), y1 = Math.max(...fam.map((r) => r.y + r.h))
    for (const [id, r] of rects) {
      if (r.x < x1 && x0 < r.x + r.w && r.y < y1 && y0 < r.y + r.h && !g.isAncestorOrSelf(p, id)) n++
    }
  }
  return n
}

function size(rects: Map<string, Rect>): [number, number] {
  if (!rects.size) return [0, 0]
  const rs = [...rects.values()]
  return [
    Math.max(...rs.map((r) => r.x + r.w)) - Math.min(...rs.map((r) => r.x)),
    Math.max(...rs.map((r) => r.y + r.h)) - Math.min(...rs.map((r) => r.y)),
  ]
}

/** Pointing difficulty from the parent's "Suggest follow-ups" button to the new box's "Answer" button. */
function fittsBits(p: Rect, box: Rect): number {
  const from = { x: p.x + 84, y: p.y + p.h - 26 }
  const to = { x: box.x + 51, y: box.y + box.h - 26 }
  return Math.log2(Math.hypot(to.x - from.x, to.y - from.y) / 31 + 1)
}

// --- geometry -------------------------------------------------------------------------------------

type Seg = [[number, number], [number, number]]

/**
 * The arrow from a parent box to a child box, as an orthogonal polyline: bottom centre -> top
 * centre if the child is below, side middle -> side middle if it is beside the parent.
 */
export function edgePath(p: Rect, c: Rect): [number, number][] {
  const pcx = p.x + p.w / 2, ccx = c.x + c.w / 2, pcy = p.y + p.h / 2, ccy = c.y + c.h / 2
  const below = c.y >= p.y + p.h
  if (below && c.x - p.x > 0 && c.x - p.x <= MAX_INDENT) {
    // Indented child (outline): down a spine in the free strip left of the children, then in from the left.
    const sx = p.x + (c.x - p.x) / 2
    return [[sx, p.y + p.h], [sx, ccy], [c.x, ccy]]
  }
  if (below && c.x >= p.x + p.w) {
    // Below and to the right: out of the parent's right side, down the gap just left of the child.
    const gx = c.x - Math.min(20, (c.x - p.x - p.w) / 2)
    return [[p.x + p.w, pcy], [gx, pcy], [gx, ccy], [c.x, ccy]]
  }
  if (below && c.x + c.w <= p.x) {
    const gx = c.x + c.w + Math.min(20, (p.x - c.x - c.w) / 2)
    return [[p.x, pcy], [gx, pcy], [gx, ccy], [c.x + c.w, ccy]]
  }
  if (below) {
    const my = (p.y + p.h + c.y) / 2
    return [[pcx, p.y + p.h], [pcx, my], [ccx, my], [ccx, c.y]]
  }
  if (c.x >= p.x + p.w) {
    const mx = (p.x + p.w + c.x) / 2
    return [[p.x + p.w, pcy], [mx, pcy], [mx, ccy], [c.x, ccy]]
  }
  if (c.x + c.w <= p.x) {
    const mx = (c.x + c.w + p.x) / 2
    return [[p.x, pcy], [mx, pcy], [mx, ccy], [c.x + c.w, ccy]]
  }
  return [[pcx, p.y + p.h], [ccx, c.y]]
}

/** Which side of each box an arrow attaches to, as normalized anchors (for tldraw bindings). */
export function edgeAnchors(p: Rect, c: Rect): { start: Point; end: Point } {
  const below = c.y >= p.y + p.h
  if (below && c.x - p.x > 0 && c.x - p.x <= MAX_INDENT) {
    return { start: { x: (c.x - p.x) / 2 / p.w, y: 1 }, end: { x: 0, y: 0.5 } }
  }
  if (below && c.x >= p.x + p.w) return { start: { x: 1, y: 0.5 }, end: { x: 0, y: 0.5 } }
  if (below && c.x + c.w <= p.x) return { start: { x: 0, y: 0.5 }, end: { x: 1, y: 0.5 } }
  if (below) return { start: { x: 0.5, y: 1 }, end: { x: 0.5, y: 0 } }
  if (c.x >= p.x + p.w) return { start: { x: 1, y: 0.5 }, end: { x: 0, y: 0.5 } }
  if (c.x + c.w <= p.x) return { start: { x: 0, y: 0.5 }, end: { x: 1, y: 0.5 } }
  return { start: { x: 0.5, y: 1 }, end: { x: 0.5, y: 0 } }
}

const segments = (pts: [number, number][]): Seg[] =>
  pts.slice(1).map((q, i): Seg => [pts[i], q]).filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1])

const pathLength = (pts: [number, number][]) =>
  segments(pts).reduce((s, [a, b]) => s + Math.hypot(b[0] - a[0], b[1] - a[1]), 0)

const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

function segmentsMeet([p1, p2]: Seg, [q1, q2]: Seg): boolean {
  const d1 = cross(q1, q2, p1), d2 = cross(q1, q2, p2), d3 = cross(p1, p2, q1), d4 = cross(p1, p2, q2)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true
  if (d1 === 0 && d2 === 0) {
    const axis = p1[0] === p2[0] && q1[0] === q2[0] ? 1 : 0
    const lo = Math.max(Math.min(p1[axis], p2[axis]), Math.min(q1[axis], q2[axis]))
    const hi = Math.min(Math.max(p1[axis], p2[axis]), Math.max(q1[axis], q2[axis]))
    return hi - lo > 0.5
  }
  return false
}

function segmentHitsRect([a, b]: Seg, r: Rect, inset = 0.5): boolean {
  const x0 = r.x + inset, x1 = r.x + r.w - inset, y0 = r.y + inset, y1 = r.y + r.h - inset
  let t0 = 0, t1 = 1
  const dx = b[0] - a[0], dy = b[1] - a[1]
  for (const [p, q] of [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dy, a[1] - y0], [dy, y1 - a[1]]]) {
    if (p === 0) {
      if (q < 0) return false
      continue
    }
    const t = q / p
    if (p < 0) {
      if (t > t1) return false
      if (t > t0) t0 = t
    } else {
      if (t < t0) return false
      if (t < t1) t1 = t
    }
  }
  return t1 - t0 > 1e-9
}

// --- tree helpers -----------------------------------------------------------------------------------

class GraphInfo {
  parentOf = new Map<string, string | null>()
  kids = new Map<string, string[]>()
  constructor(nodes: GraphNode[]) {
    for (const n of nodes) {
      this.parentOf.set(n.id, n.parent_id)
      if (n.parent_id) this.kids.set(n.parent_id, [...(this.kids.get(n.parent_id) ?? []), n.id])
    }
  }
  subtree(id: string): string[] {
    return [id, ...(this.kids.get(id) ?? []).flatMap((k) => this.subtree(k))]
  }
  /** Is `a` an ancestor of `b`, or `b` itself? */
  isAncestorOrSelf(a: string, b: string): boolean {
    for (let cur: string | null | undefined = b; cur; cur = this.parentOf.get(cur)) if (cur === a) return true
    return false
  }
  isAncestor(a: string, b: string): boolean {
    return a !== b && this.isAncestorOrSelf(a, b)
  }
}
