import { useEffect, useRef, useState } from 'react'
import { stopEventPropagation, useMaybeEditor, useValue } from 'tldraw'
import type { GraphNode, NodeAction } from '../api'
import { Elapsed } from '../components/Elapsed'
import { Icon, type IconName } from '../components/icons'
import { MIN_QUESTION, isDot, useGraphUi, type Pending } from './context'
import { NODE_WIDTH } from './layout'

// Badges only for exceptions: a card is an answered question unless it says otherwise.
const EXCEPTION_LABEL: Partial<Record<GraphNode['status'], string>> = {
  not_in_paper: 'Not in paper',
  error: 'Answer failed',
}

// Card actions as icons with tooltips; the one main action also carries its name.
const ACTIONS: { action: NodeAction; icon: IconName; label: string; text?: string }[] = [
  { action: 'answer', icon: 'answer', label: 'Answer this question again', text: 'Answer' },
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

// Below this zoom the card's text is too small to read: show the overview instead (see CardOverview).
const OVERVIEW_ZOOM = 0.45

export function NodeCard({ nodeId }: { nodeId: string }) {
  const ui = useGraphUi()
  const editor = useMaybeEditor()
  const zoom = useValue('zoom', () => editor?.getZoomLevel() ?? 1, [editor])
  const ref = useRef<HTMLDivElement>(null)
  const [selected, setSelected] = useState<string | null>(null) // follow-up shown in the box
  const [asking, setAsking] = useState(false)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState(false)
  const [editDraft, setEditDraft] = useState('')
  const [height, setHeight] = useState(0)
  const node = ui.nodes.get(nodeId)

  // Report the rendered height so the layout (and the shape's hit area) match the content.
  const { reportHeight } = ui
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(() => {
      reportHeight(nodeId, Math.ceil(el.offsetHeight))
      setHeight(el.offsetHeight)
    })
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
  const hidden = ui.hiddenBelow(node.id)
  const below = ui.cardsBelow(node.id)

  const run = (action: NodeAction) => {
    if (action === 'ask') return setAsking(true)
    if (action === 'edit') {
      setEditDraft(node.question)
      return setEditing(true)
    }
    ui.runAction(node, action)
  }
  const submitAsk = () => {
    const q = draft.trim()
    if (q.length < MIN_QUESTION) return
    ui.askQuestion(node, q)
    setDraft('')
    setAsking(false)
  }
  const submitEdit = () => {
    const q = editDraft.trim()
    if (q.length < MIN_QUESTION) return
    if (q !== node.question) ui.editQuestion(node, q)
    setEditing(false)
  }
  const badges = [
    pending && <span key="p" className="badge badge-pending">{pending.label} <Elapsed since={pending.since} /></span>,
    !pending && node.answer_outdated && <span key="o" className="badge badge-outdated">Question edited: answer outdated</span>,
    !pending && !node.answer_outdated && EXCEPTION_LABEL[node.status] &&
      <span key="s" className={`badge badge-${node.status}`}>{EXCEPTION_LABEL[node.status]}</span>,
    node.origin === 'user' && <span key="u" className="badge badge-user">Your question</span>,
  ].filter(Boolean)

  return (
    <div
      ref={ref}
      data-node-id={node.id}
      className={`node-card node-${state} ${node.origin === 'root' ? 'node-root' : ''} ${ui.highlight === node.id ? 'node-highlight' : ''}`}
    >
      {zoom < OVERVIEW_ZOOM && height > 0 && (
        <CardOverview node={node} state={state} zoom={zoom} height={height} dots={dots} hidden={hidden}
          headline={node.origin === 'root' ? ui.headline : null} pendingIds={ui.pending} />
      )}

      {(badges.length > 0 || pending?.cancel) && (
        <div className="node-meta">
          {badges}
          {pending?.cancel && (
            <button className="link-btn" style={{ pointerEvents: 'all' }} onPointerDown={stopEventPropagation}
              onClick={pending.cancel} title="Stop this request">Cancel</button>
          )}
        </div>
      )}

      {node.origin === 'root' && ui.headline && <div className="node-headline">{ui.headline}</div>}

      {editing ? (
        <div className="inline-edit">
          <textarea
            className="inline-edit-input"
            autoFocus
            value={editDraft}
            rows={2}
            style={{ pointerEvents: 'all' }}
            onPointerDown={stopEventPropagation}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                submitEdit()
              }
              if (e.key === 'Escape') setEditing(false)
            }}
            onChange={(e) => setEditDraft(e.target.value)}
          />
          <div className="inline-edit-row">
            <span className="hint">
              {editDraft.trim().length < MIN_QUESTION
                ? `Type at least ${MIN_QUESTION} characters`
                : node.answer ? 'The answer will be marked outdated; answer again to update it.' : ''}
            </span>
            <button className="btn btn-small" style={{ pointerEvents: 'all' }} onPointerDown={stopEventPropagation}
              onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn btn-small btn-primary" style={{ pointerEvents: 'all' }} onPointerDown={stopEventPropagation}
              disabled={editDraft.trim().length < MIN_QUESTION} onClick={submitEdit}>Save</button>
          </div>
        </div>
      ) : (
        <div className="node-question">{node.question}</div>
      )}
      {node.answer && <div className="node-answer">{node.answer}</div>}
      {node.status === 'error' && node.error && (
        <div className="node-error-text">The answer could not be generated. Use Answer to try again.</div>
      )}

      {(node.quotes.length > 0 || below > 0 || (!pending && node.actions.length > 0)) && (
        <div className="node-toolbar">
          {node.quotes.map((q, i) => (
            <button
              key={i}
              className={`quote-chip ${q.verified ? '' : 'quote-chip-unverified'}`}
              data-action={`quote${i}`}
              style={{ pointerEvents: 'all' }}
              onPointerDown={stopEventPropagation}
              onClick={() => ui.openQuote({ page: q.page, text: q.text, verified: q.verified })}
              title={q.verified
                ? `Show this supporting passage in the paper (page ${q.page})`
                : `Could not find this passage in the paper text; opens page ${q.page}`}
            >
              ❝ p.{q.page}{!q.verified && ' ⚠'}
            </button>
          ))}
          <span className="spacer" />
          {below > 0 && (
            <button
              className={`collapse-btn ${hidden ? 'collapse-btn-closed' : ''}`}
              style={{ pointerEvents: 'all' }}
              onPointerDown={stopEventPropagation}
              onClick={() => ui.toggleCollapse(node.id)}
              title={hidden ? `Show the ${hidden} hidden card${hidden === 1 ? '' : 's'} below` : `Hide the ${below} card${below === 1 ? '' : 's'} below`}
            >
              {hidden ? `▸ ${hidden}` : `▾ ${below}`}
            </button>
          )}
          {!pending && !editing && ACTIONS.filter((a) => node.actions.includes(a.action)).map((a) => (
            <IconButton key={a.action} icon={a.icon} label={a.label} action={a.action} text={a.text}
              tone={a.action === 'followups' || a.action === 'answer' ? 'primary' : a.action === 'delete' ? 'danger' : undefined}
              onClick={() => run(a.action)} />
          ))}
        </div>
      )}

      {showFollowups && (
        <div className="followups">
          {dots.length > 0 && (
            <div>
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
                      aria-label={`Follow-up ${i + 1}: ${d.question} (${busy ? 'answering' : DOT_LABEL[d.status]})`}
                    >
                      {i + 1}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          <div className="followup-box">
            {asking ? (
              <>
                <input
                  className="followup-input"
                  autoFocus
                  value={draft}
                  placeholder={`Ask your own question (at least ${MIN_QUESTION} characters)`}
                  style={{ pointerEvents: 'all' }}
                  onPointerDown={stopEventPropagation}
                  onKeyDown={(e) => {
                    e.stopPropagation()
                    if (e.key === 'Enter') submitAsk()
                    if (e.key === 'Escape') setAsking(false)
                  }}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <IconButton icon="send" label={draft.trim().length < MIN_QUESTION ? `Type at least ${MIN_QUESTION} characters` : 'Ask this question'}
                  tone="primary" disabled={draft.trim().length < MIN_QUESTION} onClick={submitAsk} />
                <IconButton icon="close" label="Cancel" onClick={() => setAsking(false)} />
              </>
            ) : current ? (
              <>
                <span className={`followup-question dot-text-${current.status}`} title={current.question}>
                  <b>{dots.indexOf(current) + 1}.</b> {current.question}
                </span>
                {ui.pending.has(current.id) ? (
                  <span className="followup-busy">
                    Answering… <Elapsed since={ui.pending.get(current.id)!.since} />
                    {ui.pending.get(current.id)!.cancel && (
                      <button className="link-btn" style={{ pointerEvents: 'all' }} onPointerDown={stopEventPropagation}
                        onClick={ui.pending.get(current.id)!.cancel}>Cancel</button>
                    )}
                  </span>
                ) : current.answer !== null ? (
                  <IconButton icon="goto" label="Show the card with this answer" action="box-main" text="Show"
                    onClick={() => ui.focusNode(current.id)} />
                ) : (
                  <IconButton icon="answer" label="Answer this follow-up: adds a new card" tone="primary" action="box-main"
                    text="Answer" onClick={() => ui.runAction(current, 'answer')} />
                )}
              </>
            ) : null}
          </div>
        </div>
      )}
    </div>
  )
}

function IconButton({ icon, label, onClick, tone, action, text, disabled }: {
  icon: IconName
  label: string
  onClick: () => void
  tone?: 'primary' | 'danger'
  action?: string
  text?: string // a visible label next to the icon (for the main actions)
  disabled?: boolean
}) {
  return (
    <button
      className={`icon-btn ${tone ? `icon-btn-${tone}` : ''} ${text ? 'icon-btn-text' : ''}`}
      data-action={action}
      title={label}
      aria-label={label}
      disabled={disabled}
      style={{ pointerEvents: 'all' }}
      onPointerDown={stopEventPropagation}
      onClick={onClick}
    >
      <Icon name={icon} />
      {text && <span>{text}</span>}
    </button>
  )
}

// Short words for the states a card can be in, shown when zoomed out (answered cards need none).
const OVERVIEW_STATE: Partial<Record<string, string>> = {
  pending: 'Answering…',
  outdated: 'Answer outdated',
  not_in_paper: 'Not in paper',
  error: 'Answer failed',
}

/**
 * The card as seen from far away (H8 aesthetic and minimalist design, H1 visibility of status).
 * It covers the card exactly, so the layout does not move, and shows only what still reads at
 * this size: the question in type that stays about 14 px on screen, centred and ended with "…"
 * when it does not fit; the card's state as its border colour plus a word for exceptions; and the
 * follow-up dots in the same colours as on the full card (H4 consistency). When even that type
 * would be unreadably small, the text gives way to quiet placeholder lines and the graph reads as
 * a map of shapes and colours.
 */
function CardOverview({ node, state, zoom, height, dots, hidden, headline, pendingIds }: {
  node: GraphNode
  state: string
  zoom: number
  height: number
  dots: GraphNode[]
  hidden: number
  headline: string | null
  pendingIds: Map<string, Pending>
}) {
  const font = Math.min(14 / zoom, NODE_WIDTH / 8) // page units; on screen: font * zoom
  const readable = font * zoom >= 7.5
  const pad = font * 0.6
  const lineHeight = 1.2
  const border = Math.max(1.5, 1.4 / zoom) * (node.origin === 'root' ? 1.6 : 1)
  const label = OVERVIEW_STATE[state]
  const hasFooter = dots.length > 0 || hidden > 0 || !!label
  const footer = hasFooter ? font * 0.95 : 0
  const room = height - 2 * pad - footer - 2 * border
  const isRoot = node.origin === 'root'
  const qFont = isRoot ? font * 1.1 : font
  const showHeadline = !!headline && font * 0.8 * zoom >= 9 // only while it can still be read
  const qLines = Math.max(1, Math.floor(room / (qFont * lineHeight)) - (showHeadline ? 2 : 0))
  const hLines = Math.max(0, Math.floor((room - qLines * qFont * lineHeight) / (font * 0.8 * lineHeight)))

  return (
    <div
      className={`node-overview ov-${state} ${isRoot ? 'ov-root' : ''}`}
      lang="en" /* lets the browser hyphenate long words instead of splitting them anywhere */
      style={{ borderWidth: border, borderRadius: Math.max(10, 6 / zoom), padding: pad, gap: font * 0.3 }}
      aria-hidden
    >
      <div className="ov-body">
        {readable ? (
          <>
            <div className="ov-question" style={{ fontSize: qFont, lineHeight, WebkitLineClamp: qLines }}>{node.question}</div>
            {showHeadline && hLines > 0 && (
              <div className="ov-headline" style={{ fontSize: font * 0.8, lineHeight, WebkitLineClamp: hLines }}>{headline}</div>
            )}
          </>
        ) : (
          <div className="ov-skeleton" style={{ gap: font * 0.45 }}>
            {[1, 0.92, 0.6].map((w, i) => <span key={i} style={{ width: `${w * 100}%`, height: font * 0.55 }} />)}
          </div>
        )}
      </div>
      {hasFooter && (
        <div className="ov-footer" style={{ height: footer, fontSize: font * 0.72, gap: font * 0.3 }}>
          {dots.map((d) => (
            <span key={d.id} className={`ov-dot ov-dot-${pendingIds.has(d.id) ? 'pending' : d.status}`}
              style={{ width: font * 0.5, height: font * 0.5, borderWidth: font * 0.1 }} />
          ))}
          {hidden > 0 && readable && <span className="ov-hidden">▸ {hidden} hidden</span>}
          <span className="spacer" />
          {label && readable && <span className="ov-state">{label}</span>}
        </div>
      )}
    </div>
  )
}
