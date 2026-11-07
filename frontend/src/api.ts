// Typed client for the PaperFlow backend (see backend/src/paperflow/api/schemas.py).

export type NodeStatus = 'suggested' | 'answered' | 'not_in_paper' | 'error'
export type NodeOrigin = 'root' | 'template' | 'llm' | 'user'
export type NodeAction = 'answer' | 'followups' | 'ask' | 'regenerate' | 'edit' | 'delete'

export interface PaperSummary {
  id: string
  filename: string
  title: string | null
  n_pages: number
  n_chars: number
}

export interface Quote {
  text: string
  page: number
  verified: boolean
}

export interface GraphNode {
  id: string
  parent_id: string | null
  depth: number
  position: number
  question: string
  status: NodeStatus
  origin: NodeOrigin
  answer: string | null
  answer_outdated: boolean
  quotes: Quote[]
  error: string | null
  actions: NodeAction[]
}

export interface Usage {
  calls: number
  input_tokens: number
  cached_input_tokens: number
  output_tokens: number
  cost_usd: number
  total_latency_ms: number
}

export interface Graph {
  id: string
  paper: PaperSummary
  model_alias: string
  headline: string | null
  paper_types: string[]
  selected_type: string | null
  created_at: string
  nodes: GraphNode[]
  usage: Usage
}

export interface GraphListItem {
  id: string
  paper_id: string
  paper_title: string | null
  model_alias: string
  selected_type: string | null
  created_at: string
  n_nodes: number
}

export interface NodeChange {
  nodes: GraphNode[]
  deleted_ids: string[]
  usage: Usage
}

export interface ModelInfo {
  alias: string
  provider: string
  model_id: string
  available: boolean
  is_default: boolean
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init)
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`
    try {
      const body = await res.json()
      if (typeof body.detail === 'string') message = body.detail
    } catch {
      // not JSON; keep the status text
    }
    throw new ApiError(res.status, message)
  }
  return (res.status === 204 ? undefined : await res.json()) as T
}

function json(method: string, body?: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }
}

export const api = {
  health: () => request<{ status: string }>('/health'),
  models: () => request<ModelInfo[]>('/models'),

  uploadPaper: (file: File) => {
    const body = new FormData()
    body.append('file', file)
    return request<PaperSummary>('/papers', { method: 'POST', body })
  },
  pdfUrl: (paperId: string) => `/api/papers/${paperId}/pdf`,

  listGraphs: () => request<GraphListItem[]>('/graphs'),
  getGraph: (id: string) => request<Graph>(`/graphs/${id}`),
  createGraph: (paperId: string, model?: string) =>
    request<Graph>('/graphs', json('POST', { paper_id: paperId, model })),
  startGraph: (id: string, paperType: string, model?: string) =>
    request<Graph>(`/graphs/${id}/start`, json('POST', { paper_type: paperType, model })),
  deleteGraph: (id: string) => request<void>(`/graphs/${id}`, { method: 'DELETE' }),

  // `model` = the model picked in the top bar; it is used for this call whatever model the graph was created with.
  answer: (nodeId: string, model?: string, force = false) =>
    request<NodeChange>(`/nodes/${nodeId}/answer`, json('POST', { force, model })),
  followups: (nodeId: string, model?: string) =>
    request<NodeChange>(`/nodes/${nodeId}/followups`, json('POST', { model })),
  ask: (nodeId: string, question: string, model?: string) =>
    request<NodeChange>(`/nodes/${nodeId}/ask`, json('POST', { question, model })),
  edit: (nodeId: string, question: string) =>
    request<NodeChange>(`/nodes/${nodeId}`, json('PATCH', { question })),
  deleteNode: (nodeId: string) => request<NodeChange>(`/nodes/${nodeId}`, { method: 'DELETE' }),
}
