# Experiment D1: where should new boxes go?

When a user clicks **Suggest follow-ups** or **Ask…**, new boxes appear on the canvas. D1 compares
placement strategies by replaying real and scripted growth sessions ("movies") and scoring the
canvas after every event. No participants are needed: box sizes are measured from the real UI,
and user effort is estimated with HCI models (Fitts' law).

## Strategies

| | Name | What it does | In the app |
|---|---|---|---|
| A | Rearrange all | Recompute a tidy top-down tree after every change | "Auto-layout" checkbox on |
| B | Place near parent | Put new boxes under their parent once (using a 120 px size guess, since a box is measured only after it is drawn); never move anything | "Auto-layout" checkbox off |
| C | Place nearby | Score candidate spots right / left / below the parent (never above) with the scorecard penalties; nudge blockers down at a cost (`layoutNearby`) | — (experiment only) |
| C2 | Branch lanes | Each starting question owns a lane; its branch is an indented outline below it; a lane taller than 2 screens opens a second column once (split in question order); arrows run in free gaps (`layoutLanes`) | "Layout: Lanes" (default) |

The app's "Layout" menu offers Lanes (C2), Tree (A) and Manual (B; "Tidy up" arranges into lanes once).
All layouts share one arrow rule (`edgePath` / `edgeAnchors` in `src/graph/placement.ts`).

## Pipeline

```bash
# 1. Movies: rebuild real sessions from the DB, add scripted readers (dfs, bfs, random), validate
cd backend && uv run python -m paperflow.experiments.movies
# 2. Box sizes and button positions, measured in a headless browser with the app's own card
cd frontend && node scripts/measure-heights.mjs --validate   # --validate: compare with the live canvas
# 3. Replay every movie through every strategy and score it
node scripts/d1-replay.mjs
# 4. Pictures of where boxes end up
node scripts/d1-render.mjs --graph vit --movie real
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
- *Other-branch boxes in a family*: for each box with children, the rectangle enclosing the box
  and its children; count boxes from other branches that sit inside it.

**Clean lines** (Purchase: crossings hurt understanding most; continuation)
- *Arrow crossings*: pairs of arrows that cross or run on top of each other (arrows sharing a box
  are exempt).
- *Arrows behind boxes*: an arrow passing under a box that is not its own parent or child.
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

## Results so far (32 movies; mean over movies)

| | A: rearrange all | B: place near parent |
|---|---|---|
| Jumps (>20 px) per event | 2.9 | 0 |
| Avg jump distance | 619 px | 0 |
| Overlapping pairs (end) | 0 | 29.8 |
| Avg arrow length | 909 px | 396 px |
| Other-branch boxes in a family | 0 | 85.1 |
| Arrow crossings | 0 | 23.1 |
| Arrows behind boxes | 0 | 20.8 |
| Width / height (screens) | 6.9 / 2.8 | 2.0 / 2.9 |
| Zoom to fit | 15% | 35% |
| % of area filled by boxes | 16% | 52% |
| Fitts difficulty per click | 4.63 bits | 3.89 bits |
| … as seconds (range of constants) | 0.56–1.36 s | 0.47–1.17 s |
| % clicks needing a pan | 49% | 30% |
