// Hand-made cases with known answers for the D1 scorecard.   node --test scripts/
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { edgePath, fittsTime, messiness, movement, needsPan, overlap } from './d1-metrics.mjs'

const box = (x, y, h = 100) => ({ x, y, w: 340, h })
const parents = (pairs) => new Map(Object.entries(pairs))

test('arrows leave the side of the parent that faces the child', () => {
  const p = box(0, 0)
  // below and entirely to the right: right side -> down the gap left of the child -> left side
  assert.deepEqual(edgePath(p, box(500, 300)), [[340, 50], [480, 50], [480, 350], [500, 350]])
  assert.deepEqual(edgePath(p, box(0, 200)).at(0), [170, 100]) // below: bottom centre -> top centre
  assert.deepEqual(edgePath(p, box(0, 200)).at(-1), [170, 200])
  assert.deepEqual(edgePath(p, box(400, 50)).at(0), [340, 50]) // right: right middle -> left middle
  assert.deepEqual(edgePath(p, box(400, 50)).at(-1), [400, 100])
  assert.deepEqual(edgePath(p, box(-400, 50)).at(0), [0, 50]) // left: left middle -> right middle
  // indented below (outline): down a spine at x = 12, then into the child's left side
  assert.deepEqual(edgePath(p, box(24, 300)), [[12, 100], [12, 350], [24, 350]])
})

test('outline arrows run beside earlier siblings, not behind them', () => {
  const rects = new Map([['p', box(0, 0)], ['c1', box(24, 130, 200)], ['c2', box(24, 360)], ['g1', box(48, 600)]])
  const m = messiness(rects, parents({ p: null, c1: 'p', c2: 'p', g1: 'c2' }))
  assert.equal(m.arrows_behind_boxes, 0)
  assert.equal(m.crossings, 0)
})

test('movement counts small moves and noticeable jumps separately', () => {
  const before = new Map([['a', { x: 0, y: 0 }], ['b', { x: 0, y: 0 }], ['c', { x: 0, y: 0 }]])
  const after = new Map([['a', { x: 0, y: 0 }], ['b', { x: 5, y: 0 }], ['c', { x: 0, y: 30 }], ['new', { x: 9, y: 9 }]])
  const m = movement(before, after)
  assert.equal(m.moved, 2)
  assert.equal(m.jumps, 1)
  assert.equal(m.max_move, 30)
})

test('overlap: covering vs touching vs near', () => {
  const o = overlap(new Map([['a', box(0, 0)], ['b', box(300, 50)], ['c', box(0, 100)], ['d', box(0, 310)], ['e', box(0, 205)]]))
  // a-b cover 40x50; b-c cover 40x50 (b spans y 50..150, c starts at 100);
  // a-c touch exactly (not an overlap); c-e and e-d are 5 px apart ("near")
  assert.equal(o.overlap_pairs, 2)
  assert.equal(o.overlap_area, 40 * 50 + 40 * 50)
  assert.equal(o.near_pairs, 3)
})

test('crossing arrows, arrows behind boxes, children above parents', () => {
  // Two families side by side whose arrows cross: P1 at left points to a child far right,
  // P2 at right points to a child far left (both children below).
  const rects = new Map([
    ['p1', box(0, 0)], ['c1', box(1200, 400)],
    ['p2', box(800, 0)], ['c2', box(-400, 400)],
    ['x', box(400, 220, 60)], // sits across y = 250, where both arrows run sideways: they pass behind it
  ])
  const m = messiness(rects, parents({ p1: null, p2: null, x: null, c1: 'p1', c2: 'p2' }))
  assert.equal(m.crossings, 1)
  assert.equal(m.arrows_behind_boxes, 2)
  assert.equal(m.children_above_parent, 0)

  const up = messiness(new Map([['p', box(0, 300)], ['c', box(400, 0)]]), parents({ p: null, c: 'p' }))
  assert.equal(up.children_above_parent, 1)
})

test('sibling arrows that share a line are counted; separate ones are not', () => {
  const rects = new Map([['p', box(0, 0)], ['a', box(-200, 300)], ['b', box(200, 300)]])
  // shared rule: both leave the bottom centre and run down the same stem -> touching
  assert.equal(messiness(rects, parents({ p: null, a: 'p', b: 'p' })).sibling_arrows_touching, 1)
  // own connection points and lanes -> separate
  const paths = new Map([
    ['a', [{ x: 100, y: 100 }, { x: 100, y: 180 }, { x: -30, y: 180 }, { x: -30, y: 300 }]],
    ['b', [{ x: 240, y: 100 }, { x: 240, y: 160 }, { x: 370, y: 160 }, { x: 370, y: 300 }]],
  ])
  assert.equal(messiness(rects, parents({ p: null, a: 'p', b: 'p' }), paths).sibling_arrows_touching, 0)
})

test('intruders: a box of another branch between a parent and its child', () => {
  const rects = new Map([
    ['p', box(0, 0)], ['c1', box(0, 200)], ['c2', box(800, 200)], // family spans x 0..1140
    ['other', box(400, 200)], // from another branch, sitting between the siblings
  ])
  const m = messiness(rects, parents({ p: null, other: null, c1: 'p', c2: 'p' }))
  assert.equal(m.intruders, 1)
})

test('Fitts time matches the lecture formula; pans when off-screen', () => {
  const target = { x: 300 - 14, y: -14, w: 100, h: 28 } // centre 300 px to the right, 28 px tall
  const t = fittsTime({ x: 0, y: 236 - 236 }, { ...target, y: target.y })
  assert.ok(Math.abs(t - (0.1 + 0.12 * Math.log2(300 / 28 + 1))) < 0.02)
  assert.equal(needsPan({ x: 0, y: 0 }, { x: 900, y: 0, w: 50, h: 20 }), true)
  assert.equal(needsPan({ x: 0, y: 0 }, { x: 300, y: 0, w: 50, h: 20 }), false)
})
