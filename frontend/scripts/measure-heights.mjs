#!/usr/bin/env node
// Experiment D1: measure every node card's height in every look it takes while a graph grows.
//
//   node scripts/measure-heights.mjs [--data ../experiments/d1/data] [--validate]
//
// Reads <data>/graphs/*.json (written by `uv run python -m paperflow.experiments.movies`),
// renders each card with the app's own component in a headless browser, and writes
// <data>/heights.json. Only needs re-running when the card design or the graphs change.
//
// --validate also opens every graph in the real app (backend must be running on :8000) and
// checks the canvas cards have exactly the measured heights for their current look.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const frontend = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const dataDir = resolve(frontend, args.includes('--data') ? args[args.indexOf('--data') + 1] : '../experiments/d1/data')
const validate = args.includes('--validate')
const VIEWPORT = { width: 1440, height: 900 }
const DEVICE_SCALE = 2 // a Retina laptop screen

const graphs = readdirSync(join(dataDir, 'graphs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(dataDir, 'graphs', f), 'utf8')))

const server = await createServer({ root: frontend, logLevel: 'error', server: { port: 5198 } })
await server.listen()
const base = server.resolvedUrls.local[0]
const browser = await chromium.launch()
try {
  const page = await (await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: DEVICE_SCALE })).newPage()
  page.on('pageerror', (e) => console.error('page error:', e.message))
  await page.goto(`${base}measure.html`)
  await page.waitForFunction(() => window.measureReady === true)

  const t = Date.now()
  const { heights, buttons } = await page.evaluate((g) => window.measureCards(g), graphs)
  const looks = Object.values(heights).flatMap((g) => Object.values(g).flatMap((s) => Object.values(s)))
  console.log(`measured ${looks.length} looks of ${graphs.reduce((n, g) => n + g.nodes.length, 0)} boxes ` +
    `in ${((Date.now() - t) / 1000).toFixed(1)} s (min ${Math.min(...looks)} px, max ${Math.max(...looks)} px)`)

  writeFileSync(join(dataDir, 'heights.json'), JSON.stringify({
    meta: {
      measured_at: new Date().toISOString(), browser: `chromium ${browser.version()}`,
      viewport: VIEWPORT, device_scale_factor: DEVICE_SCALE, card_width: 340,
      states: 'S unanswered | A0 answered, no children | A1 answered, with children | N not in paper | *q quotes open',
      buttons: 'per look, each action button\'s rectangle relative to the card\'s top-left corner',
    },
    heights,
    buttons,
  }, null, 1))
  console.log(`wrote ${join(dataDir, 'heights.json')}`)

  if (validate) await validateAgainstApp(page, heights)
} finally {
  await browser.close()
  await server.close()
}

/** Open each graph in the real app and compare canvas card heights with the measurements. */
async function validateAgainstApp(page, heights) {
  let checked = 0
  const mismatches = []
  for (const g of graphs) {
    const hasKids = new Set(g.nodes.map((n) => n.parent_id))
    await page.goto(`${base}?graph=${g.graph_id}`)
    await page.waitForFunction((n) => document.querySelectorAll('[data-node-id]').length === n, g.nodes.length,
      { timeout: 30000 })
    await page.waitForTimeout(800) // let fonts and layout settle
    const canvas = await page.evaluate(() =>
      Object.fromEntries([...document.querySelectorAll('[data-node-id]')].map((el) =>
        [el.getAttribute('data-node-id'), Math.ceil(el.offsetHeight)])))
    for (const n of g.nodes) {
      const look = n.status === 'suggested' ? 'S' : n.status === 'not_in_paper' ? 'N' : hasKids.has(n.id) ? 'A1' : 'A0'
      const expected = heights[g.slug][n.id][look]
      checked++
      if (canvas[n.id] !== expected) mismatches.push({ graph: g.slug, node: n.id.slice(0, 8), look, expected, canvas: canvas[n.id] })
    }
  }
  console.log(`validation: ${checked - mismatches.length}/${checked} canvas cards match the measured height exactly`)
  for (const m of mismatches.slice(0, 15)) console.log('  mismatch', m)
  if (mismatches.length) process.exitCode = 1
}
