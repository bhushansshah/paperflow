#!/usr/bin/env node
// Experiment D1: replay every growth movie through each layout and score the canvas after every
// event with the scorecard (scripts/d1-metrics.mjs). New card design: only answered questions
// are cards; suggested follow-ups are dots inside their parent's card.
//
//   node scripts/d1-replay.mjs [--data ../experiments/d1/data] [--out ../experiments/d1/results]
//                              [--graph vit] [--movie real]
//
// Layouts (all run the app's own code):
//   A   Tree         re-lay out the whole tree after every change (layoutTree)
//   B   Manual       a new card goes next to its parent once, placed with the size the app knows
//                    before it is drawn (a 120 px guess); nothing ever moves (placeNearParent)
//   C   Free         cost-scored spots right / left / below the parent (layoutNearby)
//   C2  Lanes        one lane per starting question, indented outline (layoutLanes)
//   C3  Mind map     side rules by position, nudging, own arrow points and lanes (layoutMindMap)
//
// How a movie's events change the canvas:
//   follow-ups appear  -> the parent card gets its follow-up section (look C -> CF): it grows
//   a question is answered -> it becomes a card (look C)
// Clicks (for Fitts' law): "Suggest follow-ups" on the parent; "Ask" on the parent; answering a
// follow-up = its dot on the parent card (unless it is the one already shown) + the box's button.
// The cursor stays where the last click was; cards may have moved since.
//
// Writes <out>/replay_events.csv, <out>/replay_summary.csv and <out>/final_positions.json.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { FITTS_RANGE, fittsID, messiness, movement, needsPan, overlap } from './d1-metrics.mjs'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt)
const dataDir = resolve(frontend, opt('--data', '../experiments/d1/data'))
const outDir = resolve(frontend, opt('--out', '../experiments/d1/results'))
const onlyGraph = opt('--graph', null)
const onlyMovie = opt('--movie', null)

// Load the app's layout modules (TypeScript) through Vite, so the replay runs the exact app code.
const vite = await createServer({ root: frontend, logLevel: 'error', server: { middlewareMode: true }, appType: 'custom' })
const { layoutTree, placeNearParent, NODE_WIDTH } = await vite.ssrLoadModule('/src/graph/layout.ts')
const { layoutNearby, layoutLanes } = await vite.ssrLoadModule('/src/graph/placement.ts')
const { layoutMindMap, routeEdges } = await vite.ssrLoadModule('/src/graph/mindmap.ts')
await vite.close()

const measured = JSON.parse(readFileSync(join(dataDir, 'heights.json'), 'utf8'))
const graphs = Object.fromEntries(readdirSync(join(dataDir, 'graphs')).map((f) => {
  const g = JSON.parse(readFileSync(join(dataDir, 'graphs', f), 'utf8'))
  return [g.slug, g]
}))
const movies = readdirSync(join(dataDir, 'movies')).sort()
  .map((f) => JSON.parse(readFileSync(join(dataDir, 'movies', f), 'utf8')))
  .filter((m) => graphs[m.graph] && (!onlyGraph || m.graph === onlyGraph) && (!onlyMovie || m.policy === onlyMovie))

const STRATEGIES = {
  A: (ctx) => ({ pos: layoutTree(ctx.cards, ctx.heights) }),
  B: (ctx) => {
    const pos = new Map(ctx.pos)
    if (ctx.cards.every((n) => pos.has(n.id))) return { pos }
    const layout = layoutTree(ctx.cards, ctx.knownBefore) // a new card: size not measured yet
    for (const n of [...ctx.cards].sort((a, b) => a.depth - b.depth)) {
      if (!pos.has(n.id)) pos.set(n.id, placeNearParent(n, layout, pos.get(n.parent_id)) ?? layout.get(n.id))
    }
    return { pos }
  },
  C: (ctx) => ({ pos: layoutNearby(ctx.cards, ctx.heights, ctx.pos) }),
  C2: (ctx) => ({ pos: layoutLanes(ctx.cards, ctx.heights, ctx.pos) }),
  C3: (ctx) => {
    ctx.memo.mind = layoutMindMap(ctx.cards, ctx.heights, ctx.memo.mind ?? { positions: new Map(), sides: new Map() })
    return { pos: ctx.memo.mind.positions, sides: ctx.memo.mind.sides }
  },
}
const NAMES = { A: 'Tree', B: 'Manual', C: 'Free', C2: 'Lanes', C3: 'Mind map' }

// --- replay --------------------------------------------------------------------------------------

function replay(movie, strategy) {
  const g = graphs[movie.graph]
  const H = measured.heights[movie.graph]
  const BTN = measured.buttons[movie.graph]
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const parentOf = new Map(g.nodes.map((n) => [n.id, n.parent_id]))
  const isDotKid = (n) => n.origin === 'template' || n.origin === 'llm'
  const dotsOf = (pid) => g.nodes.filter((n) => n.parent_id === pid && isDotKid(n)).sort((a, b) => a.position - b.position)
  const cards = [] // answered questions on the canvas, in the order they appeared
  const look = new Map() // card id -> C | CF
  const answered = new Set()
  const memo = {}
  let pos = new Map(), sides = null
  let cursor = null
  const rows = []

  const heights = () => new Map(cards.map((n) => [n.id, H[n.id][look.get(n.id)]]))
  const rects = () => new Map(cards.map((n) => [n.id, { ...pos.get(n.id), w: NODE_WIDTH, h: H[n.id][look.get(n.id)] }]))
  const card = (id) => cards.some((n) => n.id === id)

  movie.events.forEach((event, i) => {
    // 1. The clicks that caused this event, on the canvas as it is *before* the event.
    const ids = []
    for (const click of clicksFor(event)) {
      const r = BTN[click.card]?.[look.get(click.card)]?.[click.action]
      if (!r) throw new Error(`${movie.graph}/${movie.policy}/${strategy} event ${i}: no ${click.action} on ${click.card}`)
      const p = pos.get(click.card)
      const target = { x: p.x + r.x, y: p.y + r.y, w: r.w, h: r.h }
      if (cursor) ids.push({ id: fittsID(cursor, target), pan: needsPan(cursor, target) })
      cursor = { x: target.x + target.w / 2, y: target.y + target.h / 2 }
    }

    // 2. Apply the event to the card model.
    const before = new Map(pos)
    const knownBefore = heights()
    if (event.type === 'appear') {
      const n = byId.get(event.ids[0])
      if (n.origin === 'root') {
        cards.push(n)
        look.set(n.id, 'C')
      } else if (isDotKid(n) && card(n.parent_id)) {
        look.set(n.parent_id, 'CF') // the follow-up section appears on the parent card
      }
    } else {
      const id = event.ids[0]
      answered.add(id)
      if (!card(id)) {
        cards.push(byId.get(id))
        look.set(id, 'C')
      }
    }

    // 3. Lay out, then score.
    const out = STRATEGIES[strategy]({ cards, heights: heights(), knownBefore, pos, memo })
    pos = out.pos
    sides = out.sides ?? null
    const rs = rects()
    const paths = sides ? routeEdges(rs, parentOf, sides) : null
    rows.push({
      i, type: event.type, cards: cards.length,
      clicks: ids.length, fitts_id_sum: ids.reduce((s, c) => s + c.id, 0), pans: ids.filter((c) => c.pan).length,
      ...movement(before, pos), ...overlap(rs), ...messiness(rs, parentOf, paths),
    })
  })
  const finalRects = rects()
  const finalPaths = sides ? routeEdges(finalRects, parentOf, sides) : null
  return {
    rows,
    final: {
      positions: Object.fromEntries(pos), looks: Object.fromEntries(look),
      paths: finalPaths ? Object.fromEntries(finalPaths) : null,
    },
  }

  function clicksFor(event) {
    const n = byId.get(event.ids[0])
    if (event.type === 'appear') {
      if (n.origin === 'llm') return [{ card: n.parent_id, action: 'followups' }]
      if (n.origin === 'user') return [{ card: n.parent_id, action: 'ask' }]
      return [] // root, seed questions: added by the app
    }
    if (n.origin !== 'llm') return [] // seeds and asked questions are answered automatically
    // the box shows the first follow-up not answered yet; another one needs its dot first
    const dots = dotsOf(n.parent_id)
    const shown = dots.find((d) => !answered.has(d.id))
    const k = dots.findIndex((d) => d.id === n.id)
    return shown?.id === n.id
      ? [{ card: n.parent_id, action: 'box-main' }]
      : [{ card: n.parent_id, action: `dot${k}` }, { card: n.parent_id, action: 'box-main' }]
  }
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
    const clicks = rows.reduce((s, r) => s + r.clicks, 0)
    const moved = rows.filter((r) => r.moved > 0)
    const meanID = clicks ? rows.reduce((s, r) => s + r.fitts_id_sum, 0) / clicks : 0
    summary.push({
      graph: movie.graph, movie: movie.policy, strategy, events: rows.length, cards: last.cards,
      jumps_per_event: mean(rows.map((r) => r.jumps)),
      pct_events_with_jump: 100 * mean(rows.map((r) => (r.jumps > 0 ? 1 : 0))),
      mean_move_px: moved.length ? moved.reduce((s, r) => s + r.mean_move * r.moved, 0) / moved.reduce((s, r) => s + r.moved, 0) : 0,
      pct_events_with_overlap: 100 * mean(rows.map((r) => (r.overlap_pairs > 0 ? 1 : 0))),
      overlap_pairs_final: last.overlap_pairs,
      intruders_final: last.intruders,
      crossings_final: last.crossings,
      sibling_arrows_touching_final: last.sibling_arrows_touching,
      arrows_behind_boxes_final: last.arrows_behind_boxes,
      mean_arrow_px: last.mean_arrow_px,
      screens_wide_final: last.screens_wide,
      screens_high_final: last.screens_high,
      fit_zoom_pct_final: last.fit_zoom_pct,
      fill_pct_final: last.fill_pct,
      clicks,
      mean_fitts_id_bits: meanID,
      fitts_s_low: FITTS_RANGE.low.a + FITTS_RANGE.low.b * meanID,
      fitts_s_high: FITTS_RANGE.high.a + FITTS_RANGE.high.b * meanID,
      pct_clicks_needing_pan: clicks ? (100 * rows.reduce((s, r) => s + r.pans, 0)) / clicks : 0,
    })
  }
}

mkdirSync(outDir, { recursive: true })
writeCsv(join(outDir, 'replay_events.csv'), eventRows)
writeCsv(join(outDir, 'replay_summary.csv'), summary)
writeFileSync(join(outDir, 'final_positions.json'), JSON.stringify(finals))

const aOverlaps = eventRows.filter((r) => r.strategy === 'A' && r.overlap_pairs > 0).length
const bMoves = eventRows.filter((r) => r.strategy === 'B' && r.moved > 0).length
console.log(`sanity: A events with overlap = ${aOverlaps} (expect 0); B events with movement = ${bMoves} (expect 0)\n`)

const TABLE = [
  ['MOVEMENT'], ['jumps_per_event', 'seen cards jumping >20 px / event'], ['pct_events_with_jump', '% events with a jump'],
  ['OVERLAP'], ['overlap_pairs_final', 'overlapping pairs (end)'],
  ['FAMILIES & LINES (end)'], ['intruders_final', 'other-branch cards in a family'], ['crossings_final', 'arrow crossings'],
  ['sibling_arrows_touching_final', 'sibling arrows sharing a line'], ['arrows_behind_boxes_final', 'arrows behind a card'],
  ['mean_arrow_px', 'avg arrow length (px)'],
  ['COMPACT (end)'], ['screens_wide_final', 'width (screens)'], ['screens_high_final', 'height (screens)'],
  ['fit_zoom_pct_final', 'zoom to fit (%)'], ['fill_pct_final', '% of area filled by cards'],
  ['MOUSE'], ['mean_fitts_id_bits', 'Fitts difficulty per click (bits)'], ['pct_clicks_needing_pan', '% clicks needing a pan'],
]
console.log(`== ${movies.length} movies: mean (sd) over movies`)
console.log(`${''.padEnd(36)}${Object.keys(STRATEGIES).map((s) => `${s} ${NAMES[s]}`.padStart(16)).join('')}`)
for (const [key, name] of TABLE) {
  if (!name) { console.log(key); continue }
  const cell = (s) => {
    const v = summary.filter((r) => r.strategy === s).map((r) => r[key])
    const m = mean(v)
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, v.length - 1))
    return `${m.toFixed(m >= 100 ? 0 : 2)} (${sd.toFixed(sd >= 100 ? 0 : 1)})`.padStart(16)
  }
  console.log(`  ${name.padEnd(34)}${Object.keys(STRATEGIES).map(cell).join('')}`)
}
console.log(`\nwrote ${outDir}/replay_events.csv (${eventRows.length} rows), replay_summary.csv, final_positions.json`)

function writeCsv(path, rows) {
  const keys = Object.keys(rows[0])
  const fmt = (v) => (typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(3) : String(v))
  writeFileSync(path, [keys.join(','), ...rows.map((r) => keys.map((k) => fmt(r[k])).join(','))].join('\n') + '\n')
}
