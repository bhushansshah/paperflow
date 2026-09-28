import { useEffect, useRef } from 'react'
import { stopEventPropagation } from 'tldraw'
import type { GraphNode, NodeAction } from '../api'
import { useGraphUi } from './context'

const STATUS_LABEL: Record<GraphNode['status'], string> = {
  suggested: 'Not answered yet',
  answered: 'Answered',
  not_in_paper: 'Not in paper',
  error: 'Error',
}

const ACTION_LABEL: Record<NodeAction, string> = {
  answer: 'Answer',
  followups: 'Suggest follow-ups',
  ask: 'Ask…',
  regenerate: 'Regenerate',
  edit: 'Edit',
  delete: 'Delete',
}

const PRIMARY: NodeAction[] = ['answer', 'followups']

export function NodeCard({ nodeId }: { nodeId: string }) {
  const ui = useGraphUi()
  const ref = useRef<HTMLDivElement>(null)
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
  const primary = node.actions.filter((a) => PRIMARY.includes(a))
  const secondary = node.actions.filter((a) => !PRIMARY.includes(a))

  return (
    <div
      ref={ref}
      data-node-id={node.id}
      className={`node-card node-${state} ${node.origin === 'root' ? 'node-root' : ''}`}
    >
      <div className="node-meta">
        <span className={`badge badge-${state}`}>
          {pending ?? (node.answer_outdated ? 'Question edited: answer outdated' : STATUS_LABEL[node.status])}
        </span>
        {node.origin === 'user' && <span className="badge badge-user">Your question</span>}
      </div>

      {node.origin === 'root' && ui.headline && <div className="node-headline">{ui.headline}</div>}

      <div className="node-question">{node.question}</div>

      {node.answer && <div className="node-answer">{node.answer}</div>}

      {node.quotes.length > 0 && (
        <div className="node-quotes">
          {node.quotes.map((q, i) => (
            <div key={i} className="quote">
              <span className="quote-text">“{q.text}”</span>{' '}
              <button
                className="link"
                style={{ pointerEvents: 'all' }}
                onPointerDown={stopEventPropagation}
                onClick={() => ui.openPdfPage(q.page)}
                title="Open this page of the paper"
              >
                p. {q.page}
              </button>
              {!q.verified && (
                <span className="quote-warning" title="This passage could not be found in the paper text">
                  {' '}⚠ not found in paper
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {node.status === 'error' && node.error && <div className="node-error-text">{node.error}</div>}

      {!pending && node.actions.length > 0 && (
        <div className="node-actions">
          {primary.map((a) => (
            <ActionButton key={a} node={node} action={a} primary />
          ))}
          <span className="spacer" />
          {secondary.map((a) => (
            <ActionButton key={a} node={node} action={a} />
          ))}
        </div>
      )}
    </div>
  )
}

function ActionButton({ node, action, primary = false }: { node: GraphNode; action: NodeAction; primary?: boolean }) {
  const ui = useGraphUi()
  return (
    <button
      className={primary ? 'btn btn-primary' : `btn btn-small ${action === 'delete' ? 'btn-danger' : ''}`}
      style={{ pointerEvents: 'all' }}
      onPointerDown={stopEventPropagation}
      onClick={() => ui.runAction(node, action)}
    >
      {ACTION_LABEL[action]}
    </button>
  )
}
