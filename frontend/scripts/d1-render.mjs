#!/usr/bin/env node
// Experiment D1: draw where every box ends up under each layout strategy, as PNG figures.
//
//   node scripts/d1-render.mjs [--graph vit] [--movie real] [--scale 0.4]
//
// Needs <results>/final_positions.json from scripts/d1-replay.mjs. Cards are the app's own
// NodeCard; lines approximate the canvas arrows. Writes experiments/d1/figures/*.png.
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const arg = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt)
const dataDir = resolve(frontend, '../experiments/d1/data')
const resultsDir = resolve(frontend, arg('--results', '../experiments/d1/results'))
const figDir = resolve(frontend, '../experiments/d1/figures')
const graphSlug = arg('--graph', 'vit')
const movieName = arg('--movie', 'real')
const scale = Number(arg('--scale', '0.4'))
const only = arg('--strategy', null) // draw just one strategy
const tag = arg('--tag', '') // suffix for the file name, e.g. a variant of C

const graph = JSON.parse(readFileSync(join(dataDir, 'graphs', `${graphSlug}.json`), 'utf8'))
const heights = JSON.parse(readFileSync(join(dataDir, 'heights.json'), 'utf8')).heights[graphSlug]
const finals = JSON.parse(readFileSync(join(resultsDir, 'final_positions.json'), 'utf8'))
  .filter((f) => f.graph === graphSlug && f.movie === movieName && (!only || f.strategy === only))
const summary = readFileSync(join(resultsDir, 'replay_summary.csv'), 'utf8').trim().split('\n').map((l) => l.split(','))
const col = (row, name) => row[summary[0].indexOf(name)]
const NAMES = {
  A: 'A: rearrange all (auto-layout on)', B: 'B: place near parent (auto-layout off)', C: 'C: place nearby',
  C2: 'C2: branch lanes',
}

mkdirSync(figDir, { recursive: true })
const server = await createServer({ root: frontend, logLevel: 'error', server: { port: 5198 } })
await server.listen()
const browser = await chromium.launch()
try {
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })).newPage()
  page.on('pageerror', (e) => console.error('page error:', e.message))
  await page.goto(`${server.resolvedUrls.local[0]}measure.html`)
  await page.waitForFunction(() => window.measureReady === true)
  for (const f of finals) {
    const row = summary.find((r) => r[0] === graphSlug && r[1] === movieName && r[2] === f.strategy)
    const title = `${graph.paper_title?.slice(0, 60) ?? graphSlug} · ${movieName} movie · ${NAMES[f.strategy]} · ` +
      `${Object.keys(f.positions).length} boxes, ${col(row, 'overlap_pairs_final')} overlapping pairs`
    await page.evaluate((spec) => window.renderLayout(spec), {
      graph, positions: f.positions, looks: f.looks, heights, title, scale,
    })
    const out = join(figDir, `${graphSlug}__${movieName}__${f.strategy}${tag ? `-${tag}` : ''}.png`)
    await page.locator('#figure').screenshot({ path: out })
    console.log(`wrote ${out}`)
  }
} finally {
  await browser.close()
  await server.close()
}
