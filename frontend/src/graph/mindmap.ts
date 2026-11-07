// Layout C3 ("mind map"): cards grow outward from the main card, following the user's rules.
//
//   parent on the left of the main card   -> new card to its left or below; else above
//   parent in the centre (main card column) -> below; else left or right
//   parent on the right                    -> to its right or below; else above
//   the main card itself                   -> spread its cards below, left and right
//
// "No space" on a side is handled in the order the user chose: (b) try the next side,
// (c) nudge the cards in the way further out in that side's direction (whole branches move
// together), (a) look further out on the same side.
//
// A spot only counts as free if the card fits with a clear gap (bigger between different
// families than within one), its arrow crosses no other arrow, no arrow runs behind any card,
// and no card of another branch ends up inside the family's area.
//
// Arrows (routeEdges) leave the parent from their own connection point on the side facing the
// child and run in their own lane, so every arrow is separate; the child farthest away uses the
// lane nearest the parent, which keeps arrows of one family from crossing.
import type { GraphNode } from '../api'
import { NODE_WIDTH, type Point } from './layout'

export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export type Side = 'below' | 'left' | 'right' | 'above'

export interface MindState {
  positions: Map<string, Point>
  sides: Map<string, Side> // which side of its parent each card was placed on
}

export const GAP_SIDE = 90 // between a card and the cards beside it (room for arrow lanes)
export const GAP_ROW = 90 // between a card and the row below / above it
const GAP_STACK = 28 // between cards stacked in one column beside their parent
const GAP_ROW_X = 40 // between cards next to each other in a row
const CLEAR_FAMILY = 20 // minimum gap inside one family (parent, children, siblings)
const CLEAR_OTHER = 60 // minimum gap between different families: keeps families visibly apart
const PORT_MARGIN = 14 // keep connection points away from card corners
const PORT_GAP = 16 // minimum distance between two connection points on one side
const FURTHER_STEPS = 10 // rows tried further out
const FURTHER_COLS = 3 // columns tried further out on each side
const ROW_STEP = 160 // px between rows tried further out
const NUDGE_SPOTS = 8 // further-out spots also tried with nudging
const MAX_PUSHES = 300

const W = NODE_WIDTH

/**
 * Positions for the cards; `state` holds what was placed before (kept unless nudged).
 * A new card is placed only once its real height is known (`heights` has it): the app draws
 * it invisibly first to measure it, so placement never works with a guessed size.
 */
export function layoutMindMap(cards: GraphNode[], heights: Map<string, number>, state: MindState): MindState {
  const g = new Tree(cards)
  const h = (id: string) => heights.get(id) ?? 120
  let rects = new Map<string, Rect>()
  for (const n of cards) {
    const p = state.positions.get(n.id)
    if (p) rects.set(n.id, { x: p.x, y: p.y, w: W, h: h(n.id) })
  }
  const sides = new Map([...state.sides].filter(([id]) => rects.has(id)))
  const ctx = { g, sides }

  // Cards that grew (follow-ups added, question edited) push what they now cover further out.
  rects = settle(rects, ctx)

  const fresh = cards.filter((n) => !rects.has(n.id) && heights.has(n.id))
    .sort((a, b) => a.depth - b.depth || a.position - b.position)
  for (const n of fresh) {
    const box = { x: 0, y: 0, w: W, h: h(n.id) }
    if (!n.parent_id || !rects.has(n.parent_id)) {
      const right = Math.max(-GAP_SIDE * 3, ...[...rects.values()].map((r) => r.x + r.w))
      rects.set(n.id, { ...box, x: rects.size ? right + GAP_SIDE * 3 : 0, y: 0 })
      continue
    }
    const placed = placeCard(rects, ctx, n.id, n.parent_id, box)
    rects = placed.rects
    sides.set(n.id, placed.side)
  }
  return { positions: new Map([...rects].map(([id, r]) => [id, { x: r.x, y: r.y }])), sides }
}

// --- placing one card -------------------------------------------------------------------------

type Ctx = { g: Tree; sides: Map<string, Side> }

function sidePriority(rects: Map<string, Rect>, g: Tree, parent: string): Side[][] {
  const main = rects.get(g.root!)!
  const p = rects.get(parent)!
  if (parent === g.root) return [['below', 'left', 'right']]
  if (p.x + p.w <= main.x) return [['left', 'below'], ['above']]
  if (p.x >= main.x + main.w) return [['right', 'below'], ['above']]
  return [['below'], ['left', 'right']]
}

function placeCard(
  rects: Map<string, Rect>, ctx: Ctx, id: string, parent: string, box: Rect,
): { rects: Map<string, Rect>; side: Side } {
  const groups = sidePriority(rects, ctx.g, parent)
  // Spots that fit but break a rule: kept for the last resort (fewest broken rules wins).
  let leastBad: { rects: Map<string, Rect>; side: Side; cost: number } | null = null
  const before = graphProblems(rects, ctx)
  const evaluate = (layout: Map<string, Rect>, side: Side, pushed = false) => {
    ctx.sides.set(id, side)
    // After a nudge other families moved too, so check the whole graph, not just this family.
    const bad = pushed ? Math.max(0, graphProblems(layout, ctx) - before) : violations(layout, ctx, id)
    const cost = placementCost(layout, ctx, id, parent, side)
    ctx.sides.delete(id)
    if (bad > 0) {
      const penalised = cost + 10_000 * bad
      if (!leastBad || penalised < leastBad.cost) leastBad = { rects: layout, side, cost: penalised }
      return Infinity
    }
    return cost
  }
  const best = (cands: { rects: Map<string, Rect>; side: Side; cost: number }[]) =>
    cands.filter((c) => c.cost < Infinity).sort((a, b) => a.cost - b.cost)[0]

  // (b) the next free spot on the preferred sides, in priority order
  for (const group of groups) {
    const cands = group.map((side) => {
      const r = { ...box, ...nextSlot(rects, ctx, parent, side, box.h) }
      const layout = new Map(rects).set(id, r)
      return { rects: layout, side, cost: fits(rects, ctx, id, parent, r) ? evaluate(layout, side) : Infinity }
    })
    const b = best(cands)
    if (b) return b
  }
  // (c) nudge the cards in the way further out in that side's direction (at the next spot, or
  // the nearest spots a little further out)
  for (const group of groups) {
    const cands = group.flatMap((side) =>
      [nextSlot(rects, ctx, parent, side, box.h), ...furtherSpots(rects, parent, side, box.h).slice(0, NUDGE_SPOTS)]
        .map((spot) => {
          const pushed = pushAway(new Map(rects).set(id, { ...box, ...spot }), ctx, id, parent, side)
          if (!pushed) return { rects, side, cost: Infinity }
          const moved = [...rects.keys()].reduce(
            (s, k) => s + Math.hypot(pushed.get(k)!.x - rects.get(k)!.x, pushed.get(k)!.y - rects.get(k)!.y), 0)
          return { rects: pushed, side, cost: evaluate(pushed, side, true) + 0.5 * moved }
        }))
    const b = best(cands)
    if (b) return b
  }
  // (a) further out on the same side: a grid of spots on that side, the closest clean one wins
  for (const group of groups) {
    const cands = group.flatMap((side) =>
      furtherSpots(rects, parent, side, box.h).flatMap((spot) => {
        const r = { ...box, ...spot }
        if (!fits(rects, ctx, id, parent, r)) return []
        const layout = new Map(rects).set(id, r)
        return [{ rects: layout, side, cost: evaluate(layout, side) }]
      }))
    const b = best(cands)
    if (b) return b
  }
  // Last resort: the spot that breaks the fewest rules, else below everything.
  if (leastBad) return leastBad
  const p = rects.get(parent)!
  const bottom = Math.max(...[...rects.values()].map((r) => r.y + r.h))
  return { rects: new Map(rects).set(id, { ...box, x: p.x, y: bottom + GAP_ROW }), side: 'below' }
}

/** Where the next card goes on one side of the parent, after the cards already there. */
function nextSlot(rects: Map<string, Rect>, ctx: Ctx, parent: string, side: Side, height: number): Point {
  const p = rects.get(parent)!
  const kids = ctx.g.children(parent).filter((c) => rects.has(c) && ctx.sides.get(c) === side).map((c) => rects.get(c)!)
  if (side === 'left' || side === 'right') {
    const x = side === 'left' ? p.x - W - GAP_SIDE : p.x + p.w + GAP_SIDE
    const y = kids.length ? Math.max(...kids.map((r) => r.y + r.h)) + GAP_STACK : p.y
    return { x, y }
  }
  // Rows below / above grow away from the main card: left of it leftwards, right of it
  // rightwards; under the main card alternately right and left.
  const y = side === 'below' ? p.y + p.h + GAP_ROW : p.y - GAP_ROW - height
  const k = kids.length
  const step = W + GAP_ROW_X
  const main = rects.get(ctx.g.root!)!
  const dir = p.x + p.w <= main.x ? -1 : p.x >= main.x + main.w ? 1 : 0
  const offset = dir !== 0 ? dir * k * step : (k % 2 ? 1 : -1) * Math.ceil(k / 2) * step
  return { x: p.x + offset, y }
}

/** Spots further out on one side of the parent: columns outward x rows outward. */
function furtherSpots(rects: Map<string, Rect>, parent: string, side: Side, height: number): Point[] {
  const p = rects.get(parent)!
  const col = W + GAP_ROW_X
  const spots: Point[] = []
  for (let k = 0; k <= FURTHER_STEPS; k++) {
    for (let j = 0; j <= FURTHER_COLS; j++) {
      for (const sgn of j === 0 ? [1] : [1, -1]) {
        if (side === 'left') spots.push({ x: p.x - W - GAP_SIDE - j * col, y: p.y + sgn * k * ROW_STEP })
        if (side === 'right') spots.push({ x: p.x + p.w + GAP_SIDE + j * col, y: p.y + sgn * k * ROW_STEP })
        if (side === 'below') spots.push({ x: p.x + sgn * j * col, y: p.y + p.h + GAP_ROW + k * ROW_STEP })
        if (side === 'above') spots.push({ x: p.x + sgn * j * col, y: p.y - GAP_ROW - height - k * ROW_STEP })
      }
    }
  }
  // beside the parent never higher than its top (never above unless the side is "above")
  return spots.filter((s) => side === 'above' || s.y >= p.y)
}

const sameFamily = (g: Tree, a: string, b: string) =>
  g.parentOf.get(a) === b || g.parentOf.get(b) === a || (g.parentOf.get(a) !== undefined && g.parentOf.get(a) === g.parentOf.get(b))

const tooClose = (a: Rect, b: Rect, clear: number) =>
  a.x < b.x + b.w + clear && b.x < a.x + a.w + clear && a.y < b.y + b.h + clear && b.y < a.y + a.h + clear

/** Does the card fit at `r` with the required gaps to every other card? */
function fits(rects: Map<string, Rect>, ctx: Ctx, id: string, parent: string, r: Rect): boolean {
  for (const [oid, o] of rects) {
    const family = oid === parent || ctx.g.parentOf.get(oid) === parent
    if (tooClose(r, o, family ? CLEAR_FAMILY : CLEAR_OTHER)) return false
  }
  void id
  return true
}

/**
 * How many layout rules a new card breaks (0 = clean): an arrow of its family running behind a
 * card, crossing another arrow or sharing a stretch with a sibling's arrow; another arrow
 * running behind the new card; more cards of other branches inside a family's area.
 */
function violations(rects: Map<string, Rect>, ctx: Ctx, id: string): number {
  const routes = routeEdges(rects, ctx.g.parentOf, ctx.sides)
  const parent = ctx.g.parentOf.get(id)!
  const famEdges = [...routes].filter(([c]) => ctx.g.parentOf.get(c) === parent)
  let bad = 0
  famEdges.forEach(([c, pts], i) => {
    const segs = segments(pts)
    for (const [oid, r] of rects) {
      if (oid !== c && oid !== parent && segs.some((s) => segmentHitsRect(s, r))) bad++
    }
    for (const [c2, pts2] of routes) {
      const p2 = ctx.g.parentOf.get(c2)
      if (c2 === parent || p2 === c) continue
      if (p2 === parent && famEdges.findIndex(([k]) => k === c2) <= i) continue // each sibling pair once
      const segs2 = segments(pts2)
      if (segs.some((s) => segs2.some((t) => segmentsMeet(s, t)))) bad++
    }
  })
  const box = rects.get(id)!
  for (const [c2, pts2] of routes) {
    if (c2 === id || ctx.g.parentOf.get(c2) === id) continue
    if (segments(pts2).some((s) => segmentHitsRect(s, box))) bad++
  }
  return bad + Math.max(0, intruders(rects, ctx.g) - intruders(withoutCard(rects, id), ctx.g))
}

/** Problems anywhere in the graph: crossing arrows (or siblings sharing a stretch), arrows behind cards, intruders. */
function graphProblems(rects: Map<string, Rect>, ctx: Ctx): number {
  const routes = [...routeEdges(rects, ctx.g.parentOf, ctx.sides)].map(([c, pts]) => ({ c, p: ctx.g.parentOf.get(c), segs: segments(pts) }))
  let bad = 0
  for (let i = 0; i < routes.length; i++) {
    const e = routes[i]
    for (let j = i + 1; j < routes.length; j++) {
      const f = routes[j]
      if (e.c === f.p || f.c === e.p) continue
      if (e.segs.some((s) => f.segs.some((t) => segmentsMeet(s, t)))) bad++
    }
    for (const [oid, r] of rects) if (oid !== e.c && oid !== e.p && e.segs.some((s) => segmentHitsRect(s, r))) bad++
  }
  return bad + intruders(rects, ctx.g)
}

function withoutCard(rects: Map<string, Rect>, id: string) {
  const m = new Map(rects)
  m.delete(id)
  return m
}

/** Cost of a valid spot: short arrow, cards spread over the parent's sides, small graph. */
function placementCost(rects: Map<string, Rect>, ctx: Ctx, id: string, parent: string, side: Side): number {
  const routes = routeEdges(rects, ctx.g.parentOf, ctx.sides)
  const len = pathLength(routes.get(id) ?? [])
  const onSide = ctx.g.children(parent).filter((c) => c !== id && ctx.sides.get(c) === side).length
  const [w, h] = size(rects)
  return len + 250 * onSide + 300 * (w / 1440 + h / 850)
}

/**
 * Make room for the new card by moving the cards in the way further out in the side's
 * direction, each with its whole branch. Returns null if a card that must stay put is in the way.
 */
function pushAway(rects: Map<string, Rect>, ctx: Ctx, id: string, parent: string, side: Side): Map<string, Rect> | null {
  const out = new Map([...rects].map(([k, r]) => [k, { ...r }]))
  const fixed = new Set([id, ...ctx.g.ancestors(id)])
  for (let i = 0; i < MAX_PUSHES; i++) {
    const hit = firstCollision(out, ctx, fixed, parent)
    if (!hit) return out
    const [a, b] = hit // move b's branch away from a
    const branch = ctx.g.subtree(b).filter((k) => out.has(k))
    if (branch.some((k) => fixed.has(k))) return null
    const ra = out.get(a)!, rb = out.get(b)!
    const clear = sameFamily(ctx.g, a, b) ? CLEAR_FAMILY : CLEAR_OTHER
    const dx = side === 'left' ? ra.x - clear - (rb.x + rb.w) : side === 'right' ? ra.x + ra.w + clear - rb.x : 0
    const dy = side === 'below' ? ra.y + ra.h + clear - rb.y : side === 'above' ? ra.y - clear - (rb.y + rb.h) : 0
    if ((side === 'left' && dx >= 0) || (side === 'right' && dx <= 0) || (side === 'below' && dy <= 0) || (side === 'above' && dy >= 0)) {
      return null
    }
    for (const k of branch) {
      out.get(k)!.x += dx
      out.get(k)!.y += dy
    }
  }
  return null
}

function firstCollision(rects: Map<string, Rect>, ctx: Ctx, fixed: Set<string>, parent: string): [string, string] | null {
  const ids = [...rects.keys()]
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = ids[i], b = ids[j]
      const clear = sameFamily(ctx.g, a, b) || a === parent || b === parent ? CLEAR_FAMILY : CLEAR_OTHER
      if (!tooClose(rects.get(a)!, rects.get(b)!, clear)) continue
      // the card that may move is the one not fixed (and not an ancestor of the other)
      if (fixed.has(b) || ctx.g.isAncestor(b, a)) return [b, a]
      return [a, b]
    }
  }
  return null
}

/**
 * After cards grew (follow-ups added, question edited): a card they now cover moves out of the
 * way, with its whole branch, in its own outward direction (up for cards placed above their
 * parent, down otherwise). The card that moves is never an ancestor of the other, so a branch
 * never has to move away from itself.
 */
function settle(rects: Map<string, Rect>, ctx: Ctx): Map<string, Rect> {
  const out = new Map([...rects].map(([k, r]) => [k, { ...r }]))
  const goesUp = (id: string) => [id, ...ctx.g.ancestors(id)].some((k) => ctx.sides.get(k) === 'above')
  for (let i = 0; i < MAX_PUSHES; i++) {
    let hit: [string, string] | null = null
    const ids = [...out.keys()]
    outer: for (let a = 0; a < ids.length; a++) {
      for (let b = a + 1; b < ids.length; b++) {
        const ra = out.get(ids[a])!, rb = out.get(ids[b])!
        if (ra.x < rb.x + rb.w && rb.x < ra.x + ra.w && ra.y < rb.y + rb.h && rb.y < ra.y + ra.h) {
          hit = [ids[a], ids[b]]
          break outer
        }
      }
    }
    if (!hit) return out
    let [stay, move] = hit
    if (ctx.g.isAncestor(move, stay)) [stay, move] = [move, stay] // never move an ancestor
    else if (!ctx.g.isAncestor(stay, move)) {
      // unrelated: move the one whose outward direction takes it away from the other
      const rs = out.get(stay)!, rm = out.get(move)!
      const mAway = goesUp(move) ? rm.y < rs.y : rm.y >= rs.y
      if (!mAway) [stay, move] = [move, stay]
    }
    const rs = out.get(stay)!, rm = out.get(move)!
    const dy = goesUp(move) ? rs.y - CLEAR_FAMILY - (rm.y + rm.h) : rs.y + rs.h + CLEAR_FAMILY - rm.y
    for (const k of ctx.g.subtree(move)) if (out.has(k)) out.get(k)!.y += dy || 1
  }
  return out
}

// --- arrows -----------------------------------------------------------------------------------------

/**
 * The arrow of every card, as a polyline from its parent. Each arrow leaves the parent from its
 * own connection point on the side facing the child (spread along that side, in the order of
 * the children) and enters the child in the middle of the side facing the parent. A bent arrow
 * gets its own lane in the gap; the child farthest away uses the lane nearest the parent, so the
 * arrows of one family never cross.
 */
export function routeEdges(
  rects: Map<string, Rect>, parentOf: Map<string, string | null>, sides: Map<string, Side> = new Map(),
): Map<string, Point[]> {
  const routes = new Map<string, Point[]>()
  const bySide = new Map<string, { id: string; c: Rect }[]>()
  for (const [id, c] of rects) {
    const pid = parentOf.get(id)
    if (!pid || !rects.has(pid)) continue
    const side = sides.get(id) ?? geometricSide(rects.get(pid)!, c)
    const key = `${pid}|${side}`
    bySide.set(key, [...(bySide.get(key) ?? []), { id, c }])
  }
  for (const [key, kids] of bySide) {
    const [pid, side] = key.split('|') as [string, Side]
    const p = rects.get(pid)!
    const vertical = side === 'left' || side === 'right' // ports along a vertical side
    // child's entry point (middle of its side facing the parent) and its position along our side
    const entry = (c: Rect): Point =>
      side === 'left' ? { x: c.x + c.w, y: c.y + c.h / 2 }
        : side === 'right' ? { x: c.x, y: c.y + c.h / 2 }
          : side === 'below' ? { x: c.x + c.w / 2, y: c.y }
            : { x: c.x + c.w / 2, y: c.y + c.h }
    const along = (pt: Point) => (vertical ? pt.y : pt.x)
    kids.sort((a, b) => along(entry(a.c)) - along(entry(b.c)))
    const lo = (vertical ? p.y : p.x) + PORT_MARGIN
    const hi = (vertical ? p.y + p.h : p.x + p.w) - PORT_MARGIN
    // connection points: as close as possible to straight, but separate and in order
    const ports = kids.map((k) => Math.min(hi, Math.max(lo, along(entry(k.c)))))
    for (let i = 1; i < ports.length; i++) ports[i] = Math.max(ports[i], ports[i - 1] + PORT_GAP)
    for (let i = ports.length - 1; i >= 0; i--) {
      ports[i] = Math.min(ports[i], hi - (ports.length - 1 - i) * PORT_GAP)
      if (i < ports.length - 1) ports[i] = Math.min(ports[i], ports[i + 1] - PORT_GAP)
    }
    const edgeOf = (side: Side) =>
      side === 'left' ? p.x : side === 'right' ? p.x + p.w : side === 'below' ? p.y + p.h : p.y
    const base = edgeOf(side)
    // bent arrows: lanes in the gap, farthest child nearest the parent
    const bent = kids.map((k, i) => ({ i, far: Math.abs(along(entry(k.c)) - ports[i]) }))
      .filter((b) => b.far > 0.5).sort((a, b) => b.far - a.far)
    const gapEnd = Math.min(...kids.map((k) => Math.abs((vertical ? entry(k.c).x : entry(k.c).y) - base)))
    const sign = side === 'left' || side === 'above' ? -1 : 1
    const lane = new Map(bent.map((b, r) => [b.i, base + sign * gapEnd * (r + 1) / (bent.length + 1)]))
    kids.forEach((k, i) => {
      const e = entry(k.c)
      const start: Point = vertical ? { x: base, y: ports[i] } : { x: ports[i], y: base }
      const l = lane.get(i)
      routes.set(k.id, l === undefined
        ? [start, vertical ? { x: e.x, y: start.y } : { x: start.x, y: e.y }]
        : vertical
          ? [start, { x: l, y: start.y }, { x: l, y: e.y }, e]
          : [start, { x: start.x, y: l }, { x: e.x, y: l }, e])
    })
  }
  return routes
}

/** Which side of the parent a card is on, from positions alone (when not recorded). */
export function geometricSide(p: Rect, c: Rect): Side {
  if (c.y >= p.y + p.h) return 'below'
  if (c.y + c.h <= p.y) return 'above'
  if (c.x + c.w <= p.x) return 'left'
  if (c.x >= p.x + p.w) return 'right'
  return 'below'
}

// --- geometry ------------------------------------------------------------------------------------------

type Seg = [Point, Point]

const segments = (pts: Point[]): Seg[] =>
  pts.slice(1).map((q, i): Seg => [pts[i], q]).filter(([a, b]) => a.x !== b.x || a.y !== b.y)

const pathLength = (pts: Point[]) => segments(pts).reduce((s, [a, b]) => s + Math.hypot(b.x - a.x, b.y - a.y), 0)

const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x)

function segmentsMeet([p1, p2]: Seg, [q1, q2]: Seg): boolean {
  const d1 = cross(q1, q2, p1), d2 = cross(q1, q2, p2), d3 = cross(p1, p2, q1), d4 = cross(p1, p2, q2)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true
  if (d1 === 0 && d2 === 0) {
    const vertical = p1.x === p2.x && q1.x === q2.x
    const a = (pt: Point) => (vertical ? pt.y : pt.x)
    const lo = Math.max(Math.min(a(p1), a(p2)), Math.min(a(q1), a(q2)))
    const hi = Math.min(Math.max(a(p1), a(p2)), Math.max(a(q1), a(q2)))
    return hi - lo > 0.5
  }
  return false
}

function segmentHitsRect([a, b]: Seg, r: Rect, inset = 0.5): boolean {
  const x0 = r.x + inset, x1 = r.x + r.w - inset, y0 = r.y + inset, y1 = r.y + r.h - inset
  let t0 = 0, t1 = 1
  const dx = b.x - a.x, dy = b.y - a.y
  for (const [p, q] of [[-dx, a.x - x0], [dx, x1 - a.x], [-dy, a.y - y0], [dy, y1 - a.y]]) {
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

/**
 * Cards of other branches that sit between a parent and one of its children (inside the
 * rectangle spanned by the two), so they look like part of that family. Each card is counted
 * once per family.
 */
function intruders(rects: Map<string, Rect>, g: Tree): number {
  let n = 0
  for (const [p, kids] of g.kidsMap) {
    const pr = rects.get(p)
    if (!pr) continue
    const strangers = new Set<string>()
    for (const k of kids) {
      const kr = rects.get(k)
      if (!kr) continue
      const x0 = Math.min(pr.x, kr.x), y0 = Math.min(pr.y, kr.y)
      const x1 = Math.max(pr.x + pr.w, kr.x + kr.w), y1 = Math.max(pr.y + pr.h, kr.y + kr.h)
      for (const [id, r] of rects) {
        if (r.x < x1 && x0 < r.x + r.w && r.y < y1 && y0 < r.y + r.h && !g.isAncestorOrSelf(p, id)) strangers.add(id)
      }
    }
    n += strangers.size
  }
  return n
}

function size(rects: Map<string, Rect>): [number, number] {
  const rs = [...rects.values()]
  return [
    Math.max(...rs.map((r) => r.x + r.w)) - Math.min(...rs.map((r) => r.x)),
    Math.max(...rs.map((r) => r.y + r.h)) - Math.min(...rs.map((r) => r.y)),
  ]
}

class Tree {
  parentOf = new Map<string, string | null>()
  kidsMap = new Map<string, string[]>()
  root: string | null = null
  constructor(nodes: GraphNode[]) {
    for (const n of [...nodes].sort((a, b) => a.position - b.position)) {
      this.parentOf.set(n.id, n.parent_id)
      if (n.parent_id) this.kidsMap.set(n.parent_id, [...(this.kidsMap.get(n.parent_id) ?? []), n.id])
      else this.root ??= n.id
    }
  }
  children(id: string): string[] {
    return this.kidsMap.get(id) ?? []
  }
  subtree(id: string): string[] {
    return [id, ...this.children(id).flatMap((k) => this.subtree(k))]
  }
  ancestors(id: string): string[] {
    const out: string[] = []
    for (let p = this.parentOf.get(id); p; p = this.parentOf.get(p)) out.push(p)
    return out
  }
  isAncestorOrSelf(a: string, b: string): boolean {
    for (let cur: string | null | undefined = b; cur; cur = this.parentOf.get(cur)) if (cur === a) return true
    return false
  }
  isAncestor(a: string, b: string): boolean {
    return a !== b && this.isAncestorOrSelf(a, b)
  }
}
