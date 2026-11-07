#!/usr/bin/env node
// Experiment D1: replay every growth movie through the layout strategies and score the canvas
// after each event with the full scorecard (scripts/d1-metrics.mjs).
//
//   node scripts/d1-replay.mjs [--data ../experiments/d1/data] [--out ../experiments/d1/results]
//
// Strategies (both use the app's own code from src/graph/layout.ts):
//   A  "Auto-layout on":  every change re-lays out the whole tree with the true box sizes.
//   B  "Auto-layout off": a new box is placed once, next to its parent, using the size the app
//      knows at that moment (a 120 px guess, since a box is measured only after it is drawn);
//      existing boxes never move.
//
// Mouse time follows the clicks in each movie: "Suggest follow-ups" on the parent when LLM
// follow-ups appear, "Ask…" on the parent when a user question appears, "Answer" on a box when
// a follow-up is answered (seed questions and asked questions are answered automatically).
// The cursor stays where the last click was; boxes may have moved since.
//
// Writes <out>/replay_events.csv, <out>/replay_summary.csv and <out>/final_positions.json.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { FITTS_RANGE, fittsID, messiness, movement, needsPan, overlap } from './d1-metrics.mjs'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, dflt) => resolve(frontend, args.includes(name) ? args[args.indexOf(name) + 1] : dflt)
const dataDir = opt('--data', '../experiments/d1/data')
const outDir = opt('--out', '../experiments/d1/results')
// Layout C weights to override, e.g. --weights '{"crossing":2000,"grow":150}'
const weightOverrides = args.includes('--weights') ? JSON.parse(args[args.indexOf('--weights') + 1]) : {}
// Layout C: treat unanswered boxes as this tall while placing (0 = measured size only)
const RESERVE = args.includes('--reserve') ? Number(args[args.indexOf('--reserve') + 1]) : 0
// Layout C2: lane height (px) at which a lane opens its second column (default: placement.ts TALL_LANE)
const TALL = args.includes('--tall') ? { tallLane: Number(args[args.indexOf('--tall') + 1]) } : {}

// Load the app's layout module (TypeScript) through Vite, so the replay runs the exact app code.
const vite = await createServer({ root: frontend, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
const { layoutTree, placeNearParent, NODE_WIDTH } = await vite.ssrLoadModule('/src/graph/layout.ts')
const { layoutNearby, layoutLanes, DEFAULT_WEIGHTS } = await vite.ssrLoadModule('/src/graph/placement.ts')
await vite.close()
const WEIGHTS_C = { ...DEFAULT_WEIGHTS, ...weightOverrides }
console.log(`layout C weights: ${JSON.stringify(WEIGHTS_C)}`)

const measured = JSON.parse(readFileSync(join(dataDir, 'heights.json'), 'utf8'))
const graphs = Object.fromEntries(readdirSync(join(dataDir, 'graphs')).map((f) => {
  const g = JSON.parse(readFileSync(join(dataDir, 'graphs', f), 'utf8'))
  return [g.slug, g]
}))
// --graph vit and/or --movie real: replay a subset (for quick experiments)
const onlyGraph = args.includes('--graph') ? args[args.indexOf('--graph') + 1] : null
const onlyMovie = args.includes('--movie') ? args[args.indexOf('--movie') + 1] : null
const movies = readdirSync(join(dataDir, 'movies')).sort()
  .map((f) => JSON.parse(readFileSync(join(dataDir, 'movies', f), 'utf8')))
  .filter((m) => (!onlyGraph || m.graph === onlyGraph) && (!onlyMovie || m.policy === onlyMovie))

const STRATEGIES = {
  A: (ctx) => layoutTree(ctx.visible, ctx.trueHeights()),
  B: (ctx) => {
    if (ctx.event.type !== 'appear') return ctx.pos
    const layout = layoutTree(ctx.visible, ctx.knownBefore) // new boxes: size not measured yet
    const pos = new Map(ctx.pos)
    for (const n of [...ctx.visible].sort((a, b) => a.depth - b.depth)) {
      if (!pos.has(n.id)) pos.set(n.id, placeNearParent(n, layout, pos.get(n.parent_id)) ?? layout.get(n.id))
    }
    return pos
  },
  // C waits until new boxes are drawn, so it places them with their true sizes.
  C: (ctx) => layoutNearby(ctx.current(), ctx.trueHeights(), ctx.pos, WEIGHTS_C, { reserveUnanswered: RESERVE }),
  // C2 "branch lanes": each starting question owns a lane; its branch is an indented outline.
  C2: (ctx) => layoutLanes(ctx.current(), ctx.trueHeights(), ctx.pos, { reserveUnanswered: RESERVE, ...TALL }),
}

// --- replay --------------------------------------------------------------------------------------

function replay(movie, strategy) {
  const g = graphs[movie.graph]
  const H = measured.heights[movie.graph]
  const B = measured.buttons[movie.graph]
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const parentOf = new Map(g.nodes.map((n) => [n.id, n.parent_id]))
  const visible = []
  const look = new Map() // id -> S | A0 | A1 | N
  let pos = new Map()
  let cursor = null
  const rows = []

  const trueHeights = () => new Map(visible.map((n) => [n.id, H[n.id][look.get(n.id)]]))
  const rects = () => new Map(visible.map((n) => [n.id, { ...pos.get(n.id), w: NODE_WIDTH, h: H[n.id][look.get(n.id)] }]))

  movie.events.forEach((event, i) => {
    // 1. The click that caused this event, on the canvas as it is *before* the event.
    const click = clickFor(event, byId)
    let fitts = null, pan = null
    if (click) {
      const r = B[click.box]?.[look.get(click.box)]?.[click.action]
      if (!r) throw new Error(`${movie.graph}/${movie.policy} event ${i}: no ${click.action} button on ${click.box}`)
      const p = pos.get(click.box)
      const target = { x: p.x + r.x, y: p.y + r.y, w: r.w, h: r.h }
      if (cursor) {
        fitts = fittsID(cursor, target)
        pan = needsPan(cursor, target)
      }
      cursor = { x: target.x + target.w / 2, y: target.y + target.h / 2 }
    }

    // 2. Apply the event.
    const before = new Map(pos)
    const knownBefore = trueHeights()
    if (event.type === 'appear') {
      for (const id of event.ids) {
        visible.push(byId.get(id))
        look.set(id, byId.get(id).origin === 'root' ? 'A0' : 'S')
      }
      const parent = parentOf.get(event.ids[0])
      if (parent && look.get(parent) === 'A0') look.set(parent, 'A1') // "Suggest follow-ups" goes away
    } else {
      const id = event.ids[0]
      const hasKids = visible.some((n) => n.parent_id === id)
      look.set(id, byId.get(id).status === 'not_in_paper' ? 'N' : hasKids ? 'A1' : 'A0')
    }

    // 3. Lay out, then score.
    // Boxes as the app sees them now (status follows the movie, not the final graph).
    const STATUS = { S: 'suggested', A0: 'answered', A1: 'answered', N: 'not_in_paper' }
    const current = () => visible.map((n) => ({ ...n, status: STATUS[look.get(n.id)] }))
    pos = STRATEGIES[strategy]({ event, visible, pos, knownBefore, trueHeights, current })
    const rs = rects()
    rows.push({
      i, type: event.type, boxes: visible.length, click: click?.action ?? '', fitts_id_bits: fitts ?? '', pan: pan ?? '',
      ...movement(before, pos), ...overlap(rs), ...messiness(rs, parentOf),
    })
  })
  return { rows, final: { positions: Object.fromEntries(pos), looks: Object.fromEntries(look) } }
}

function clickFor(event, byId) {
  const n = byId.get(event.ids[0])
  if (event.type === 'appear') {
    if (n.origin === 'llm') return { box: n.parent_id, action: 'followups' }
    if (n.origin === 'user') return { box: n.parent_id, action: 'ask' }
    return null // root, seed questions: added by the app
  }
  return n.origin === 'llm' ? { box: n.id, action: 'answer' } : null // seeds/asks: answered automatically
}

// --- run and summarise -----------------------------------------------------------------------------

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const eventRows = []
const summary = []
const finals = []
for (const movie of movies) {
  for (const strategy of Object.keys(STRATEGIES)) {
    const { rows, final } = replay(movie, strategy)
    finals.push({ graph: movie.graph, movie: movie.policy, strategy, ...final })
    rows.forEach((r) => eventRows.push({ graph: movie.graph, movie: movie.policy, strategy, ...r }))
    const last = rows.at(-1)
    const clicks = rows.filter((r) => r.fitts_id_bits !== '')
    const meanID = mean(clicks.map((r) => r.fitts_id_bits))
    const moved = rows.filter((r) => r.moved > 0)
    summary.push({
      graph: movie.graph, movie: movie.policy, strategy, events: rows.length, boxes: last.boxes,
      // movement
      moved_per_event: mean(rows.map((r) => r.moved)),
      jumps_per_event: mean(rows.map((r) => r.jumps)),
      pct_events_with_jump: 100 * mean(rows.map((r) => (r.jumps > 0 ? 1 : 0))),
      mean_move_px: moved.length ? moved.reduce((s, r) => s + r.mean_move * r.moved, 0) / moved.reduce((s, r) => s + r.moved, 0) : 0,
      max_move_px: Math.max(...rows.map((r) => r.max_move)),
      // overlap
      pct_events_with_overlap: 100 * mean(rows.map((r) => (r.overlap_pairs > 0 ? 1 : 0))),
      overlap_pairs_final: last.overlap_pairs,
      near_pairs_final: last.near_pairs,
      // closeness
      mean_arrow_px: last.mean_arrow_px,
      intruders_final: last.intruders,
      // lines
      crossings_final: last.crossings,
      arrows_behind_boxes_final: last.arrows_behind_boxes,
      children_above_parent_final: last.children_above_parent,
      // neat
      pct_aligned_final: last.pct_aligned,
      screens_wide_final: last.screens_wide,
      screens_high_final: last.screens_high,
      fit_zoom_pct_final: last.fit_zoom_pct,
      fill_pct_final: last.fill_pct,
      // mouse
      clicks: clicks.length,
      mean_fitts_id_bits: meanID,
      fitts_s_low: FITTS_RANGE.low.a + FITTS_RANGE.low.b * meanID,
      fitts_s_high: FITTS_RANGE.high.a + FITTS_RANGE.high.b * meanID,
      pct_clicks_needing_pan: 100 * mean(clicks.map((r) => (r.pan ? 1 : 0))),
    })
  }
}

mkdirSync(outDir, { recursive: true })
writeCsv(join(outDir, 'replay_events.csv'), eventRows)
writeCsv(join(outDir, 'replay_summary.csv'), summary)
writeFileSync(join(outDir, 'final_positions.json'), JSON.stringify(finals))

// Sanity checks: A re-lays out a tidy tree (never overlaps); B never moves existing boxes.
const aOverlaps = eventRows.filter((r) => r.strategy === 'A' && r.overlap_pairs > 0).length
const bMoves = eventRows.filter((r) => r.strategy === 'B' && r.moved > 0).length
console.log(`sanity: A events with overlap = ${aOverlaps} (expect 0); B events with movement = ${bMoves} (expect 0)\n`)

const TABLE = [
  ['MOVEMENT (per event)'],
  ['jumps_per_event', 'old boxes jumping >20 px'],
  ['pct_events_with_jump', '% events with a jump'],
  ['mean_move_px', 'avg jump distance (px)'],
  ['OVERLAP'],
  ['pct_events_with_overlap', '% events leaving an overlap'],
  ['overlap_pairs_final', 'overlapping pairs (end)'],
  ['CLOSENESS (end)'],
  ['mean_arrow_px', 'avg arrow length (px)'],
  ['intruders_final', 'other-branch boxes in a family'],
  ['CLEAN LINES (end)'],
  ['crossings_final', 'arrow crossings'],
  ['arrows_behind_boxes_final', 'arrows running behind a box'],
  ['children_above_parent_final', 'children above their parent'],
  ['NEAT & COMPACT (end)'],
  ['pct_aligned_final', '% boxes aligned with another'],
  ['screens_wide_final', 'width (screens)'],
  ['screens_high_final', 'height (screens)'],
  ['fit_zoom_pct_final', 'zoom to fit (%)'],
  ['fill_pct_final', '% of graph area filled by boxes'],
  ['MOUSE (per click)'],
  ['mean_fitts_id_bits', 'difficulty to next button (bits)'],
  ['fitts_s_low', '  as seconds, a=0 b=0.12'],
  ['fitts_s_high', '  as seconds, a=0.2 b=0.25'],
  ['pct_clicks_needing_pan', '% clicks needing a pan'],
]
console.log(`== all ${movies.length} movies: mean (sd) over movies`)
console.log(`${''.padEnd(36)}${Object.keys(STRATEGIES).map((s) => s.padStart(18)).join('')}`)
for (const [key, name] of TABLE) {
  if (!name) { console.log(key); continue }
  const cell = (s) => {
    const v = summary.filter((r) => r.strategy === s).map((r) => r[key])
    const m = mean(v)
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, v.length - 1))
    return `${m.toFixed(m >= 100 ? 0 : 2)} (${sd.toFixed(sd >= 100 ? 0 : 2)})`.padStart(18)
  }
  console.log(`  ${name.padEnd(34)}${Object.keys(STRATEGIES).map(cell).join('')}`)
}
console.log(`\nwrote ${outDir}/replay_events.csv (${eventRows.length} rows), replay_summary.csv, final_positions.json`)

function writeCsv(path, rows) {
  const keys = Object.keys(rows[0])
  const fmt = (v) => (typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(3) : String(v))
  writeFileSync(path, [keys.join(','), ...rows.map((r) => keys.map((k) => fmt(r[k])).join(','))].join('\n') + '\n')
}
