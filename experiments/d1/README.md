# Experiment D1: where should new boxes go?

When a user clicks **Suggest follow-ups** or **Ask…**, new boxes appear on the canvas. D1 compares
placement strategies by replaying real and scripted growth sessions ("movies") and scoring the
canvas after every event. No participants are needed: box sizes are measured from the real UI,
and user effort is estimated with HCI models (Fitts' law).

## Layouts

Card model (new design): only answered questions are cards; suggested follow-ups are dots inside
their parent's card, so "Suggest follow-ups" makes the parent card taller (look C -> CF).

| | Name | What it does | In the app |
|---|---|---|---|
| A | Tree | Re-lay out a tidy top-down tree after every change (`layoutTree`) | Layout: Tree |
| B | Manual | Place a new card next to its parent once (with a 120 px size guess, since a card is measured only after it is drawn); never move anything (`placeNearParent`) | Layout: Manual |
| C | Free | Score spots right / left / below the parent, nudge blockers down at a cost (`layoutNearby`) | experiment only |
| C2 | Lanes | One lane per starting question, indented outline, second column when a lane is taller than 2 screens (`layoutLanes`) | Layout: Lanes |
| C3 | Mind map | Side priority by the parent's position relative to the main card; "no space" order: next side, nudge outward, further out; per-arrow connection points and lanes (`layoutMindMap`, `routeEdges` in `src/graph/mindmap.ts`) | Layout: Compact layout (default) |

## Pipeline

```bash
# 1. Movies: rebuild real sessions from the DB, add scripted readers (dfs, bfs, random), validate
cd backend && uv run python -m paperflow.experiments.movies --skip ecczn-paper   # the 8 study papers
# 2. Box sizes and button positions, measured in a headless browser with the app's own card
cd frontend && node scripts/measure-heights.mjs --validate   # --validate: compare with the live canvas
# 3. Replay every movie through every strategy and score it
node scripts/d1-replay.mjs
# 4. Pictures of where cards end up
node scripts/d1-render.mjs --graph vit --movie real --strategy C3
# 5. Statistics: Mind map vs each layout, paired over the 8 papers, Holm-corrected
cd .. && uv run --directory backend --with scipy python ../experiments/d1/stats.py
# Tests for the scorecard geometry
node --test scripts/
```

Data: `data/graphs/` (8 final graphs), `data/movies/` (32 movies), `data/heights.json`.
Results: `results/replay_summary.csv` (one row per movie × strategy), `results/replay_events.csv`
(one row per event), `figures/`.

## Scorecard (all in canvas pixels at 100% zoom; boxes are 340 px wide; screen 1440×900)

Code: `frontend/scripts/d1-metrics.mjs` (tests: `d1-metrics.test.mjs`).

**Movement**: did boxes the user had already seen move? For every box on the canvas before an
event: distance its top-left corner moved. *Moved* = more than 1 px; *jump* = more than 20 px
(noticeable). Reported per event: number of jumps, % of events with a jump, average distance.

**Overlap**: pairs of boxes whose rectangles intersect, and the covered area. Pairs closer than
8 px without overlapping are reported separately ("near") and not counted as a problem.

**Closeness** (Gestalt proximity)
- *Arrow length*: length of each parent→child arrow. Arrows leave the parent on the side facing
  the child (bottom→top if the child is below, side→side if it is beside).
- *Other-branch boxes in a family*: boxes of other branches that sit between a parent and one of
  its children (inside the rectangle spanned by the two), each counted once per family.

**Clean lines** (Purchase: crossings hurt understanding most; continuation)
- *Arrow crossings*: pairs of arrows that cross or run on top of each other (arrows sharing a box
  are exempt).
- *Arrows behind boxes*: an arrow passing under a box that is not its own parent or child.
- *Sibling arrows sharing a line*: two arrows from the same parent that touch anywhere (run on top
  of each other or cross); "each arrow separate" means 0. Mind map is scored on the arrows it draws
  (its routes); the other layouts on the shared arrow rule.
- *Children above their parent*: forbidden in C; counted for all strategies.

**Neat & compact**
- *% aligned*: boxes whose left or top edge lines up (±2 px) with another box's.
- *Size*: width and height of the whole graph in screens; *zoom to fit* (capped at 100%);
  *% filled*: share of the graph's bounding rectangle covered by boxes.

**Mouse** (Fitts' law. The main measure is the *index of difficulty* ID = log₂(D/W + 1) in bits,
with D the distance to the button's centre and W its smaller side, as in the "smaller-of" 2D
model. All layouts are scored on the same clicks, so mean time = a + b × mean ID: which layout is
faster never depends on a and b, and since only D/W matters, neither does the zoom level.
Seconds are shown only as an illustration, for a range of constants: a = 0 / b = 0.12 s/bit
(lecture 9 example) to a = 0.2 s / b = 0.25 s/bit (closer to published mouse throughputs of a
few bits/s, e.g. MacKenzie, Sellen & Buxton, CHI '91). Constants are not fitted to our users.)
- Each movie's clicks: *Suggest follow-ups* on the parent when follow-ups appear, *Ask…* on the
  parent when a user question appears, *Answer* on a follow-up when it is answered (seed and
  asked questions are answered automatically, no click).
- *Fitts time*: from the centre of the last clicked button to the centre of the next one. The
  cursor stays where it was, even if the layout moved the boxes in between.
- *Needs a pan*: with the view centred on the last click, the next button is off-screen.

## Results (new card design, 32 sessions; per-paper paired tests in `results/stats.csv`)

| | A Tree | B Manual | C Free | C2 Lanes | C3 Mind map |
|---|---|---|---|---|---|
| Seen cards jumping >20 px, per step | 1.69 | 0 | 0.25 | 0.83 | 0.26 |
| Overlapping card pairs | 0 | 34.6 | 0 | 0 | 0 |
| Other-branch cards inside a family | 0 | 61.6 | 4.3 | 0 | 0.8 |
| Arrow crossings | 0 | 4.2 | 0.25 | 0 | 0.09 |
| Sibling arrows sharing a line | 8.6 | 14.5 | 7.1 | 10.0 | 0.03 |
| Arrows behind a card | 0 | 14.9 | 1.2 | 0 | 0.38 |
| Average arrow length (px) | 643 | 262 | 241 | 670 | 217 |
| Zoom to fit (%) | 28.6 | 33.1 | 39.5 | 25.8 | 29.3 |
| Fitts difficulty per click (bits) | 3.28 | 2.84 | 3.19 | 3.28 | 3.26 |
| % clicks needing a pan | 26 | 18 | 27 | 27 | 32 |
