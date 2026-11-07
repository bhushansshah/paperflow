// Experiment D1 scorecard: every measure, computed from box rectangles (canvas px, 100% zoom).
// Used by scripts/d1-replay.mjs to evaluate layouts (and later as the cost of layout C).
//
// Groups (see experiments/d1/README.md for the plain-language version):
//   movement   old boxes that moved when something changed           -> movement()
//   overlap    boxes covering each other                             -> overlap()
//   closeness  arrow length; boxes of other branches inside a family  -> messiness()
//   lines      arrow crossings; arrows behind boxes; child above parent -> messiness()
//   neat       boxes sharing a left/top edge; graph size, fit zoom    -> messiness()
//   mouse      Fitts time from one clicked button to the next; pans   -> fittsTime(), needsPan()

export const BOX_W = 340
export const VIEW = { w: 1440, h: 850 } // 1440x900 screen minus the top bar
export const FITTS = { a: 0.1, b: 0.12 } // seconds, seconds/bit (lecture 9 example values)
export const MOVED_PX = 1
export const JUMP_PX = 20
export const NEAR_PX = 8
export const ALIGN_PX = 2

// --- geometry ----------------------------------------------------------------------------------

/**
 * The arrow from a parent box to a child box, as an orthogonal polyline.
 * Same rule as the app (src/graph/placement.ts edgePath):
 *   child below, slightly indented (up to 100 px, an outline): down a spine left of the child,
 *     then into its left side;
 *   child below and entirely to the right (left): out of the parent's right (left) side, down
 *     the gap next to the child, into its near side;
 *   child below, overlapping horizontally: bottom centre -> top centre;
 *   child beside the parent: side middle -> side middle.
 * (Boxes that overlap, which only layout B produces, fall back to bottom -> top.)
 */
export function edgePath(p, c) {
  const pcx = p.x + p.w / 2, ccx = c.x + c.w / 2, pcy = p.y + p.h / 2, ccy = c.y + c.h / 2
  const below = c.y >= p.y + p.h
  if (below && c.x - p.x > 0 && c.x - p.x <= 100) {
    // Indented child (outline): down a spine left of the child, then in from the left side.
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

const segments = (pts) => pts.slice(1).map((q, i) => [pts[i], q]).filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1])
const pathLength = (pts) => segments(pts).reduce((s, [a, b]) => s + Math.hypot(b[0] - a[0], b[1] - a[1]), 0)

function cross(o, a, b) {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
}

/** Two segments cross (properly) or lie on top of each other for a stretch. */
function segmentsMeet([p1, p2], [q1, q2]) {
  const d1 = cross(q1, q2, p1), d2 = cross(q1, q2, p2), d3 = cross(p1, p2, q1), d4 = cross(p1, p2, q2)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true
  if (d1 === 0 && d2 === 0) { // collinear: overlapping stretch of positive length?
    const axis = p1[0] === p2[0] && q1[0] === q2[0] ? 1 : 0
    const lo = Math.max(Math.min(p1[axis], p2[axis]), Math.min(q1[axis], q2[axis]))
    const hi = Math.min(Math.max(p1[axis], p2[axis]), Math.max(q1[axis], q2[axis]))
    return hi - lo > 0.5
  }
  return false
}

/** Does the segment pass through the inside of the rectangle (Liang-Barsky clipping)? */
function segmentHitsRect([a, b], r, inset = 0.5) {
  const x0 = r.x + inset, x1 = r.x + r.w - inset, y0 = r.y + inset, y1 = r.y + r.h - inset
  let t0 = 0, t1 = 1
  const dx = b[0] - a[0], dy = b[1] - a[1]
  for (const [p, q] of [[-dx, a[0] - x0], [dx, x1 - a[0]], [-dy, a[1] - y0], [dy, y1 - a[1]]]) {
    if (p === 0) { if (q < 0) return false; continue }
    const t = q / p
    if (p < 0) { if (t > t1) return false; if (t > t0) t0 = t } else { if (t < t0) return false; if (t < t1) t1 = t }
  }
  return t1 - t0 > 1e-9
}

const intersectArea = (a, b) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))

// --- measures ------------------------------------------------------------------------------------

/** How far the boxes that were already on the canvas moved (before/after: id -> {x, y}). */
export function movement(before, after) {
  const d = [...before].map(([id, p]) => Math.hypot(after.get(id).x - p.x, after.get(id).y - p.y))
  const moved = d.filter((x) => x > MOVED_PX)
  return {
    moved: moved.length,
    jumps: d.filter((x) => x > JUMP_PX).length,
    mean_move: moved.length ? moved.reduce((a, b) => a + b, 0) / moved.length : 0,
    max_move: Math.max(0, ...d),
  }
}

/** Pairs of boxes that cover each other, the covered area, and near-touching pairs. rects: id -> rect */
export function overlap(rects) {
  const r = [...rects.values()]
  let pairs = 0, area = 0, near = 0
  for (let a = 0; a < r.length; a++) {
    for (let b = a + 1; b < r.length; b++) {
      const ox = Math.min(r[a].x + r[a].w, r[b].x + r[b].w) - Math.max(r[a].x, r[b].x)
      const oy = Math.min(r[a].y + r[a].h, r[b].y + r[b].h) - Math.max(r[a].y, r[b].y)
      if (ox > 0 && oy > 0) { pairs++; area += ox * oy } else if (ox > -NEAR_PX && oy > -NEAR_PX) near++
    }
  }
  return { overlap_pairs: pairs, overlap_area: Math.round(area), near_pairs: near }
}

/**
 * Closeness, clean lines and neatness of the boxes on the canvas.
 * rects: id -> rect; parentOf: id -> parent id (or null); paths (optional): id -> the arrow as
 * the layout drew it ([{x, y}, ...]); without it, arrows follow the shared rule (edgePath).
 */
export function messiness(rects, parentOf, paths = null) {
  const ids = [...rects.keys()]
  const edges = ids.filter((id) => parentOf.get(id) && rects.has(parentOf.get(id))).map((id) => {
    const p = parentOf.get(id)
    const pts = paths?.get(id)?.map((q) => [q.x, q.y]) ?? edgePath(rects.get(p), rects.get(id))
    return { child: id, parent: p, segs: segments(pts), length: pathLength(pts) }
  })

  // Lines: arrow pairs that cross (arrows sharing a box are exempt), arrows through other boxes.
  // Separate arrows: two arrows from the same parent that touch anywhere other than at a shared
  // start point (they run on top of each other, or cross) read as one line, not as two.
  let crossings = 0, siblingsTouching = 0
  for (let i = 0; i < edges.length; i++) {
    for (let j = i + 1; j < edges.length; j++) {
      const e = edges[i], f = edges[j]
      if (e.child === f.parent || f.child === e.parent) continue
      const meet = e.segs.some((s) => f.segs.some((t) => segmentsMeet(s, t)))
      if (e.parent === f.parent) siblingsTouching += meet ? 1 : 0
      else crossings += meet ? 1 : 0
    }
  }
  let behind = 0
  for (const e of edges) {
    for (const id of ids) {
      if (id === e.parent || id === e.child) continue
      if (e.segs.some((s) => segmentHitsRect(s, rects.get(id)))) behind++
    }
  }
  const above = edges.filter((e) => rects.get(e.child).y < rects.get(e.parent).y - 0.5).length

  // Closeness: arrow length; boxes of other branches between a parent and one of its children
  // (inside the rectangle spanned by the two), each counted once per family.
  const kids = new Map()
  for (const e of edges) kids.set(e.parent, [...(kids.get(e.parent) ?? []), e.child])
  const subtree = (id) => [id, ...(kids.get(id) ?? []).flatMap(subtree)]
  let intruders = 0
  for (const [p, cs] of kids) {
    const pr = rects.get(p)
    const own = new Set(subtree(p))
    const strangers = new Set()
    for (const c of cs) {
      const cr = rects.get(c)
      const box = {
        x: Math.min(pr.x, cr.x), y: Math.min(pr.y, cr.y),
        w: Math.max(pr.x + pr.w, cr.x + cr.w) - Math.min(pr.x, cr.x),
        h: Math.max(pr.y + pr.h, cr.y + cr.h) - Math.min(pr.y, cr.y),
      }
      for (const id of ids) if (!own.has(id) && intersectArea(box, rects.get(id)) > 0) strangers.add(id)
    }
    intruders += strangers.size
  }

  // Neat: share a left or top edge with another box; size of the whole graph.
  const all = [...rects.values()]
  const aligned = all.filter((r) => all.some((o) => o !== r && (Math.abs(o.x - r.x) <= ALIGN_PX || Math.abs(o.y - r.y) <= ALIGN_PX))).length
  const minX = Math.min(...all.map((r) => r.x)), maxX = Math.max(...all.map((r) => r.x + r.w))
  const minY = Math.min(...all.map((r) => r.y)), maxY = Math.max(...all.map((r) => r.y + r.h))
  const width = maxX - minX, height = maxY - minY
  return {
    mean_arrow_px: edges.length ? edges.reduce((s, e) => s + e.length, 0) / edges.length : 0,
    intruders,
    crossings,
    sibling_arrows_touching: siblingsTouching,
    arrows_behind_boxes: behind,
    children_above_parent: above,
    pct_aligned: all.length > 1 ? (100 * aligned) / all.length : 100,
    width_px: width,
    height_px: height,
    screens_wide: width / VIEW.w,
    screens_high: height / VIEW.h,
    fit_zoom_pct: 100 * Math.min(1, VIEW.w / width, VIEW.h / height),
    fill_pct: (100 * all.reduce((s, r) => s + r.w * r.h, 0)) / (width * height),
  }
}

/**
 * Fitts' index of difficulty in bits (Shannon form, "smaller-of" target size as in lecture 6).
 * Layouts are compared on the same clicks, so mean time = a + b * mean ID: the ranking of layouts
 * depends only on the ID, never on a and b. Only distance / size matters, so zoom does not either.
 */
export function fittsID(from, target) {
  const cx = target.x + target.w / 2, cy = target.y + target.h / 2
  const d = Math.hypot(cx - from.x, cy - from.y)
  return Math.log2(d / Math.min(target.w, target.h) + 1)
}

/** Seconds to reach `target` for given constants (default: the lecture's example values). */
export function fittsTime(from, target, { a, b } = FITTS) {
  return a + b * fittsID(from, target)
}

/** Range of constants for showing ID in seconds: lecture example .. closer to published mouse throughput. */
export const FITTS_RANGE = { low: { a: 0, b: 0.12 }, high: { a: 0.2, b: 0.25 } }

/** With the view centred on the last click, is the next button off-screen (the user must pan)? */
export function needsPan(from, target) {
  const cx = target.x + target.w / 2, cy = target.y + target.h / 2
  return Math.abs(cx - from.x) > VIEW.w / 2 || Math.abs(cy - from.y) > VIEW.h / 2
}
