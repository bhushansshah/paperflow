# PaperFlow

PaperFlow turns a research paper into a question-driven diagram that the reader grows, checks and
rearranges. You upload a PDF; PaperFlow answers "What is this paper doing?" and a few starting
questions, each on its own card. From any card you can ask a suggested follow-up question or your own,
and the answer appears as a new card next to it. Every answer is written from the paper itself and
carries short quotes with page numbers, which open the paper with the passage highlighted.

![The PaperFlow interface](reports/figures/paperflow_ui.png)

## Features

- **Graph from a PDF**: the main card gives a one-sentence headline and a short answer to "What is this
  paper doing?"; starting questions depend on the paper type (method, benchmark or survey).
- **Grounded answers**: answers come only from the paper. Each quote is checked against the paper's
  text; quotes that cannot be found are marked ⚠, and questions the paper does not answer say
  **Not in paper** instead of guessing.
- **Quote highlighting**: clicking a quote marker (**❝ p.N**) opens the paper beside the graph and
  highlights the passage, even when the quote differs slightly from the PDF text.
- **Follow-up questions**: suggested next questions appear as numbered dots on a card; one click on
  **Answer** turns a question into a new card. You can also ask your own question.
- **Card actions**: regenerate or edit an answer, delete a branch (undoable), hide the cards below.
- **Layouts**: the **Compact layout** (default) grows branches outward from the main card and never moves
  cards already on screen; **Lanes**, **Tree** and **Manual** are also available.
- **Zoomed-out view**: cards shrink to their question, a state colour and their follow-up dots; further
  out, the graph becomes a map of its shapes.
- **Search and help**: **/** finds a question in the graph; **?** opens a one-page guide.
- **Several AI providers**: OpenAI, Anthropic, Google Gemini and OpenRouter, selectable in **Settings**,
  which also shows what the graph has cost so far.
- **Whiteboard**: the canvas is a full tldraw whiteboard, so you can draw and add notes around the graph.

## Code structure

```
paperflow/
├── backend/                     Python 3.13 + FastAPI + SQLite
│   ├── src/paperflow/
│   │   ├── api/                 HTTP API (app.py) and request/response schemas
│   │   ├── graph/               graph builder: root, answers, follow-ups, storage
│   │   ├── ingest/              PDF text extraction with PyMuPDF, paper storage
│   │   ├── llm/                 model layer: registry, service, structured output
│   │   │   └── providers/       OpenAI-compatible, Anthropic, Gemini, offline fake
│   │   ├── experiments/         rebuilds growth sessions for the layout comparison
│   │   ├── cli.py               command-line tool
│   │   └── db.py, config.py     database and settings
│   ├── prompts/                 versioned prompts and seed questions per paper type
│   ├── models.yaml              available models and their prices
│   └── tests/                   pytest tests
├── frontend/                    React + TypeScript + Vite + tldraw
│   ├── src/
│   │   ├── App.tsx              top bar, graph loading, layouts, settings
│   │   ├── api.ts               calls to the backend
│   │   ├── graph/               cards (NodeCard), arrows, layouts (mindmap.ts = compact layout)
│   │   └── components/          PDF panel with quote highlighting, help, dialogs, icons
│   └── scripts/                 layout comparison: measuring, replaying, scoring, pictures
├── experiments/d1/              layout comparison data, results and analysis
└── reports/                     course report: LaTeX source, figures, compiled PDF
```

## Setup

Requirements: Python 3.13 with [uv](https://docs.astral.sh/uv/), Node.js, and an API key for at least
one provider (OpenAI, Anthropic, Google Gemini or OpenRouter).

```bash
# Backend
cd backend
cp .env.example .env          # add the API keys you have; missing keys just disable those models
uv sync
uv run paperflow models       # shows which models are usable
uv run uvicorn paperflow.api.app:app --reload   # http://127.0.0.1:8000/docs

# Frontend (separate terminal)
cd frontend
npm install
npm run dev                   # http://localhost:5173, proxies /api to the backend
```

Papers, graphs and the log of model calls are stored in `backend/data/` (not in the repository).

## Using the portal

1. **New graph from PDF** uploads the paper. PaperFlow answers "What is this paper doing?" on the main
   card. If the paper fits several types, you pick one; its starting questions are then answered in
   parallel and appear as they arrive. **Open a graph** reopens an earlier one.
2. Read a card: its question, a short answer and quote markers. Click a quote to see the passage
   highlighted in the paper; **Show paper** / **Hide paper** toggles the panel.
3. Grow the graph: on a card, ✦ suggests 2–3 follow-up questions as numbered dots. Click a dot to read
   its question, then **Answer**. Dot colours: open, green = answered (has a card), yellow = the paper
   does not say, red = failed (answer again).
4. Ask your own question, regenerate or edit an answer, or delete a branch with the card's buttons.
   Re-answering a card that has children asks for confirmation, since the branch below is replaced.
5. Choose a **Layout**: Compact layout, Lanes, Tree, or Manual (**Tidy up** arranges the cards once).
   Changing the layout can be undone.
6. Scroll or pinch to zoom, **/** to find a question, **?** for the guide. **Settings** picks the AI model.

## Command-line tool

The backend can also be used from the terminal (run these in `backend/`):

```bash
uv run paperflow ingest paper.pdf
uv run paperflow ask "What is this paper doing?" --pdf paper.pdf -m claude-sonnet -m gpt-sol -m gemini-flash
uv run paperflow calls        # recent calls + per-model token/cost/latency totals

# Graphs
uv run paperflow graph build paper.pdf [--type benchmark] [-m model] [--brief]
uv run paperflow graph start <graph-id> <type>      # pick the type if the paper had several
uv run paperflow graph answer <node-id> [--force]   # [Answer] button
uv run paperflow graph followups <node-id>          # [Suggest follow-ups] button
uv run paperflow graph ask <node-id> "Your question?"
uv run paperflow graph edit <node-id> "New question?"   # marks the answer outdated
uv run paperflow graph show <graph-id> [--brief] [--json]
uv run paperflow graph list
```

## HTTP API

Interactive docs: http://127.0.0.1:8000/docs (while the backend runs).

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/models` | Registered models, key availability, default |
| GET / POST | `/api/papers` | List papers / upload a PDF |
| GET | `/api/papers/{id}`, `/api/papers/{id}/pdf` | Paper metadata / the PDF file |
| POST | `/api/graphs` | Root call (~2–3 s). Seed questions come back **unanswered** |
| POST | `/api/graphs/{id}/start` | Pick the paper type when several were detected |
| GET / DELETE | `/api/graphs/{id}` | Full graph (nodes + cost/usage) / delete it |
| GET | `/api/graphs?paper_id=` | List graphs |
| POST | `/api/nodes/{id}/answer` | **Answer** button (`{"force": true}` regenerates) |
| POST | `/api/nodes/{id}/followups` | **Suggest follow-ups** button |
| POST | `/api/nodes/{id}/ask` | Add and answer the user's own question under a node |
| PATCH | `/api/nodes/{id}` | Edit a question, root included (marks an existing answer outdated) |
| DELETE | `/api/nodes/{id}` | Delete a node and its subtree |

Every node carries `actions`: the buttons it currently allows (`answer`, `followups`, `ask`,
`regenerate`, `edit`, `delete`). Node operations return the changed/new nodes (including the
parent, whose actions may change) and updated usage totals. Refused actions return 409 with a reason.

After `POST /api/graphs`, the frontend answers the seed questions with parallel
`/answer` requests so each box fills in as soon as its answer arrives.

## AI models

All model calls go through `LLMService` (`backend/src/paperflow/llm/service.py`), which:

1. resolves an alias from `backend/models.yaml` to a provider + model id + pricing,
2. dispatches to that provider's adapter (`llm/providers/`: OpenAI, OpenRouter, Anthropic, Gemini, and an offline `fake`),
3. logs every request to the `llmcall` table: tokens (incl. cached / cache-write / reasoning), cost, latency, status, prompt name/version, paper/graph/node ids, and the request and response.

To add a model, add an entry to `models.yaml`; no code changes are needed. Cost comes from
OpenRouter's reported cost when available, otherwise from the pricing table. It is logged as
null when the price is unknown.

Structured output: `complete_structured(model, request, PydanticSchema)` embeds the JSON Schema
in the prompt, validates the reply with Pydantic, and retries once, passing back the validation error.

## Tests

```bash
cd backend && uv run pytest          # backend: ingestion, model layer, graph builder, API
cd frontend && npm run build          # frontend: type check and production build
```

## Evaluation and report

- **Heuristic evaluation**: the portal was checked against Nielsen's ten usability heuristics, with
  severity ratings from 0 to 4. It found 17 problems (5 major, 8 minor, 4 cosmetic); all were fixed.
- **Layout comparison**: card-adding sessions on eight papers were replayed with the tree and the
  compact layout and scored after every new card. Details and scripts:
  [experiments/d1/README.md](experiments/d1/README.md).

  | Mean per graph (lower is better) | Tree | Compact |
  |---|---|---|
  | Sibling arrows sharing a line | 8.6 | 0.03 |
  | Boxes that jump when one is added | 1.69 | 0.26 |
  | Average arrow length (px) | 643 | 217 |
  | Overlapping box pairs | 0 | 0 |
  | Boxes from another branch inside a family | 0 | 0.8 |

- **Report**: [reports/paperflow_report.pdf](reports/paperflow_report.pdf). To rebuild it after editing
  the source (needs [Tectonic](https://tectonic-typesetting.github.io/), which also runs BibTeX):

  ```bash
  cd reports && tectonic paperflow_report.tex
  ```

## Note on tldraw

tldraw runs without a license key in development and shows a small "Get a license for production"
notice in the corner. Hosting the portal needs a license key; see https://tldraw.dev/pricing.
