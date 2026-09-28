# PaperFlow

An interactive tool that turns a research paper into a question-driven flow diagram
the reader can inspect, expand and refine (human-in-the-loop).

```
frontend/  React + TypeScript + Vite + tldraw   (canvas, PDF viewer, refinement UI)
backend/   Python 3.13 + FastAPI + SQLite       (PDF ingestion, LLM layer, graph builder)
```

## Setup

```bash
# Backend
cd backend
cp .env.example .env          # add the API keys you have
uv sync
uv run paperflow models       # shows which models are usable
uv run uvicorn paperflow.api.app:app --reload   # http://127.0.0.1:8000/docs

# Frontend (separate terminal)
cd frontend
npm install
npm run dev                   # http://localhost:5173, proxies /api to the backend
```

## Using the app

1. **New graph from PDF** uploads the paper. PaperFlow asks "What is this paper doing?" (the root box shows a
   one-sentence headline and the answer). If the paper fits several types, you pick one; its starting
   questions are then answered in parallel and appear as they arrive.
2. Every box shows its question, answer, verbatim quotes (click **p. N** to open that page in the side
   panel; ⚠ marks a quote that couldn't be found in the paper) and the buttons it currently allows:
   **Answer**, **Suggest follow-ups**, **Ask…**, **Regenerate**, **Edit**, **Delete**.
3. Re-answering a node that has children (after **Edit**, or **Regenerate**) asks for confirmation, since
   the branch below is replaced. For the root this restarts the graph.
4. The canvas is a full tldraw whiteboard: draw, add shapes and notes around the graph. Question boxes
   can only be removed with their **Delete** button. Drawings are saved in the browser per graph.
5. **Auto-layout** keeps the tree tidy on every change; switch it off to arrange boxes yourself
   (**Tidy up** re-arranges once).

## Backend CLI

```bash
uv run paperflow ingest paper.pdf
uv run paperflow ask "What is this paper doing?" --pdf paper.pdf -m claude-sonnet -m gpt-sol -m gemini-flash
uv run paperflow calls        # recent calls + per-model token/cost/latency totals
uv run pytest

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

## Model access

All model calls go through `LLMService` (`backend/src/paperflow/llm/service.py`), which:

1. resolves an alias from `backend/models.yaml` to a provider + model id + pricing,
2. dispatches to that provider's adapter (`llm/providers/`: OpenAI, OpenRouter, Anthropic, Gemini, and an offline `fake`),
3. logs every request to the `llmcall` table: tokens (incl. cached / cache-write / reasoning), cost, latency, status, prompt name/version, paper/graph/node ids, and the request and response.

To add a model, add an entry to `models.yaml`; no code changes are needed. Cost comes from
OpenRouter's reported cost when available, otherwise from the pricing table. It is logged as
null when the price is unknown.

Structured output: `complete_structured(model, request, PydanticSchema)` embeds the JSON Schema
in the prompt, validates the reply with Pydantic, and retries once, passing back the validation error.

## Design decisions (agreed 2026-09-25)

| | Decision |
|---|---|
| G1 | Questions: hybrid. Per-paper-type templates seed the first level; the LLM proposes deeper follow-ups |
| G2 | Expansion: lazy. The root plus first levels are generated; clicking a node grows that branch by two levels |
| G3 | Context: the full paper text in every call (prompt-cached). Retrieval over chunks is a later experiment |
| G4 | Every answer carries verbatim quotes + page numbers, fuzzy-verified against the extracted text |
| G5 | Max depth / branching limits; the user controls further growth |
| G6 | Node operations: expand, ask a custom question, regenerate, shorten/expand, delete branch, manual edit |
| M1 | Our own thin adapters per provider (no LiteLLM) |
| M2 | JSON Schema in the prompt + Pydantic validation; fall back to native structured output per provider if needed |
| M3 | Extract text with PyMuPDF (with page markers) rather than sending PDFs to the models |
| M4 | Prices live in `models.yaml`; each logged call stores the price snapshot it used |
| D1 | Root node: one-sentence headline + summary (≤120 words) + paper types |
| D2 | Paper types to start: method, benchmark, survey (seed questions in `backend/prompts/seed_questions.yaml`) |
| D3 | Node = question + answer (≤120 words) + 0–2 verbatim quotes with page numbers (only when relevant) |
| D4 | Build = root + the chosen type's seed questions, answered in parallel, then stop. The user grows the graph node by node |
| D5 | Two node actions. **Answer** (unanswered node): paper + root→node path. **Suggest follow-ups** (answered node without children): paper + path with answers + all questions in other branches → 2–3 unanswered children. Follow-up calls run one at a time per graph |
| D6 | Questions the paper does not answer are marked `not_in_paper`; no actions are offered on them |
| D7 | A paper with several detected types: the user picks one before seed questions are added |
| D8 | Editing a question (root included) marks the answer outdated. A new answer — after an edit or a regenerate — deletes the node's subtree, since it was built on the old question/answer. A failed re-answer keeps everything |

## Roadmap

- [x] Phase 1: project setup
- [x] Phase 2: LLM layer, cost/usage logging, PDF ingestion, CLI
- [x] Phase 3: graph builder v1 (question tree), iterated from the CLI on real papers
- [x] Phase 4: graph API
- [x] Phase 5: tldraw node boxes, tree auto-layout, PDF side panel, confirmations
- [ ] Phase 6: refinement operations + interaction logging for the user study

Note: tldraw runs without a license key in development. Hosting it for a user study needs a
(free) hobby license key; see https://tldraw.dev/pricing.
