import { useEffect, useState } from 'react'
import { Tldraw } from 'tldraw'
import 'tldraw/tldraw.css'
import { api, type PaperSummary } from './api'

export default function App() {
  const [backendOk, setBackendOk] = useState<boolean | null>(null)
  const [paper, setPaper] = useState<PaperSummary | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    api.health().then(() => setBackendOk(true), () => setBackendOk(false))
  }, [])

  async function onUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setError(null)
    try {
      setPaper(await api.uploadPaper(file))
    } catch (err) {
      setError(String(err))
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <h1>PaperFlow</h1>
        <input type="file" accept="application/pdf" onChange={onUpload} />
        {paper && (
          <span>
            {paper.title ?? paper.filename} · {paper.n_pages} pages
          </span>
        )}
        {error && <span className="error">{error}</span>}
        <span className="status">
          backend: {backendOk === null ? '…' : backendOk ? 'connected' : 'offline'}
        </span>
      </header>
      <main className="canvas">
        <Tldraw />
      </main>
    </div>
  )
}
