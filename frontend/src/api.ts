export interface PaperSummary {
  id: string
  filename: string
  title: string | null
  n_pages: number
  n_chars: number
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, init)
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`)
  return res.json() as Promise<T>
}

export const api = {
  health: () => request<{ status: string }>('/health'),
  uploadPaper: (file: File) => {
    const body = new FormData()
    body.append('file', file)
    return request<PaperSummary>('/papers', { method: 'POST', body })
  },
}
