import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation } from 'tldraw'
import type { GraphNode, NodeAction } from '../api'
import { Icon, type IconName } from '../components/icons'
import { isDot, useGraphUi } from './context'

const STATUS_LABEL: Record<GraphNode['status'], string> = {
  suggested: 'Not answered yet',
  answered: 'Answered',
  not_in_paper: 'Not in paper',
  error: 'Error',
}

// Card actions as icons; the tooltip names the action (recognition over recall).
const ACTIONS: { action: NodeAction; icon: IconName; label: string }[] = [
  { action: 'answer', icon: 'answer', label: 'Answer this question' },
  { action: 'followups', icon: 'followups', label: 'Suggest follow-up questions' },
  { action: 'ask', icon: 'ask', label: 'Ask your own question' },
  { action: 'regenerate', icon: 'regenerate', label: 'Regenerate the answer' },
  { action: 'edit', icon: 'edit', label: 'Edit the question' },
  { action: 'delete', icon: 'delete', label: 'Delete this card and everything below it' },
]

const DOT_LABEL: Record<GraphNode['status'], string> = {
  suggested: 'not answered yet',
  answered: 'answered',
  not_in_paper: 'not in the paper',
  error: 'answer failed',
}

export function NodeCard({ nodeId }: { nodeId: string }) {
  const ui = useGraphUi()
  const ref = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState<string | null>(null) // follow-up shown in the box
  const [asking, setAsking] = useState(false)
  const [draft, setDraft] = useState('')
  const node = ui.nodes.get(nodeId)

  // Report the rendered height so the layout (and the shape's hit area) match the content.
  const { reportHeight } = ui
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(() => reportHeight(nodeId, Math.ceil(el.offsetHeight)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [nodeId, reportHeight])

  if (!node) return null
  const pending = ui.pending.get(node.id)
  const state = pending ? 'pending' : node.answer_outdated ? 'outdated' : node.status
  const dots = ui.childrenOf(node.id).filter(isDot)
  // Default selection: the first follow-up not answered yet (else the first one).
  const current = dots.find((d) => d.id === selected) ?? dots.find((d) => d.status !== 'answered') ?? dots[0]
  const showFollowups = dots.length > 0 || asking

  const run = (action: NodeAction) => {
    if (action === 'ask') {
      setAsking(true)
      return
    }
    ui.runAction(node, action)
  }
  const submitAsk = () => {
    const q = draft.trim()
    if (q.length < 3) return
    ui.askQuestion(node, q)
    setDraft('')
    setAsking(false)
  }

  return (
    <div ref={ref} data-node-id={node.id} className={`node-card node-${state} ${node.origin === 'root' ? 'node-root' : ''}`}>
      <div className="node-meta">
        <span className={`badge badge-${state}`}>
          {pending ?? (node.answer_outdated ? 'Question edited: answer outdated' : STATUS_LABEL[node.status])}
        </span>
        {node.origin === 'user' && <span className="badge badge-user">Your question</span>}
      </div>

      {node.origin === 'root' && ui.headline && <div className="node-headline">{ui.headline}</div>}
      <div className="node-question">{node.question}</div>
      {node.answer && <div className="node-answer">{node.answer}</div>}
      {node.status === 'error' && node.error && <div className="node-error-text">{node.error}</div>}

      {(node.quotes.length > 0 || (!pending && node.actions.length > 0)) && (
        <div className="node-toolbar">
          {node.quotes.map((q, i) => (
            <button
              key={i}
              className={`quote-chip ${q.verified ? '' : 'quote-chip-unverified'}`}
              data-action={`quote${i}`}
              style={{ pointerEvents: 'all' }}
              onPointerDown={stopEventPropagation}
              onClick={() => ui.openQuote({ page: q.page, text: q.text })}
              title={q.verified
                ? `Show this supporting passage in the paper (page ${q.page})`
                : `Could not find this passage in the paper text; opens page ${q.page}`}
            >
              ❝ p.{q.page}{!q.verified && ' ⚠'}
            </button>
          ))}
          <span className="spacer" />
          {!pending && ACTIONS.filter((a) => node.actions.includes(a.action)).map((a) => (
            <IconButton key={a.action} icon={a.icon} label={a.label} action={a.action}
              tone={a.action === 'followups' || a.action === 'answer' ? 'primary' : a.action === 'delete' ? 'danger' : undefined}
              onClick={() => run(a.action)} />
          ))}
        </div>
      )}

      {showFollowups && (
        <div className="followups">
          {dots.length > 0 && (
            <div className="followup-dots" role="tablist" aria-label="Follow-up questions">
              {dots.map((d, i) => {
                const busy = ui.pending.has(d.id)
                return (
                  <button
                    key={d.id}
                    role="tab"
                    aria-selected={d.id === current?.id}
                    className={`followup-dot dot-${busy ? 'pending' : d.status} ${d.id === current?.id ? 'dot-selected' : ''}`}
                    data-action={`dot${i}`}
                    style={{ pointerEvents: 'all' }}
                    onPointerDown={stopEventPropagation}
                    onClick={() => {
                      setSelected(d.id)
                      setAsking(false)
                    }}
                    title={`Follow-up ${i + 1}: ${d.question} (${busy ? 'answering…' : DOT_LABEL[d.status]})`}
                  />
                )
              })}
            </div>
          )}
          <div className="followup-box">
            {asking ? (
              <>
                <input
                  className="followup-input"
                  autoFocus
                  value={draft}
                  placeholder="Ask your own question…"
                  style={{ pointerEvents: 'all' }}
                  onPointerDown={stopEventPropagation}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.key === 'Enter') submitAsk()
                    if (e.key === 'Escape') setAsking(false)
                  }}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <IconButton icon="send" label="Ask this question" tone="primary" onClick={submitAsk} />
                <IconButton icon="close" label="Cancel" onClick={() => setAsking(false)} />
              </>
            ) : current ? (
              <>
                <span className={`followup-question dot-text-${current.status}`} title={current.question}>
                  {current.question}
                </span>
                {ui.pending.has(current.id) ? (
                  <span className="followup-busy">Answering…</span>
                ) : current.answer !== null ? (
                  <IconButton icon="goto" label="Show the card with this answer" action="box-main"
                    onClick={() => ui.focusNode(current.id)} />
                ) : (
                  <IconButton icon="answer" label="Answer this follow-up (adds a card)" tone="primary" action="box-main"
                    onClick={() => ui.runAction(current, 'answer')} />
                )}
                {node.actions.includes('ask') && (
                  <IconButton icon="ask" label="Ask your own question" onClick={() => setAsking(true)} />
                )}
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}

function IconButton({ icon, label, onClick, tone, action }: {
  icon: IconName
  label: string
  onClick: () => void
  tone?: 'primary' | 'danger'
  action?: string
}) {
  return (
    <button
      className={`icon-btn ${tone ? `icon-btn-${tone}` : ''}`}
      data-action={action}
      title={label}
      aria-label={label}
      style={{ pointerEvents: 'all' }}
      onPointerDown={stopEventPropagation}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  )
}
