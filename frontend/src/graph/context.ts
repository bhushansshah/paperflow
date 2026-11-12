import { createContext, useContext } from 'react'
import type { GraphNode, NodeAction } from '../api'

export interface Pending {
  label: string // what is running ("Answering…")
  since: number // ms timestamp, for the elapsed-time display
  cancel?: () => void // stops the request (and the model call on the server)
}

// Node content lives in React state (from the backend); tldraw shapes only store the
// node id and size. Shape components read the rest through this context.
export interface GraphUi {
  nodes: Map<string, GraphNode>
  headline: string | null // one-sentence summary of the paper, shown on the root box
  childrenOf: (nodeId: string) => GraphNode[] // in question order
  pending: Map<string, Pending> // nodeId -> what is running on it
  highlight: string | null // a card just added: shown with a brief glow
  hiddenBelow: (nodeId: string) => number // cards hidden because this card's branch is collapsed (0 = open)
  cardsBelow: (nodeId: string) => number // all cards in this card's branch
  toggleCollapse: (nodeId: string) => void
  runAction: (node: GraphNode, action: NodeAction) => void
  askQuestion: (parent: GraphNode, question: string) => void
  editQuestion: (node: GraphNode, question: string) => void
  openQuote: (quote: { page: number; text?: string; verified?: boolean }) => void
  focusNode: (nodeId: string) => void // pan the canvas to a card
  reportHeight: (nodeId: string, height: number) => void
}

export const GraphUiContext = createContext<GraphUi | null>(null)

export function useGraphUi(): GraphUi {
  const ui = useContext(GraphUiContext)
  if (!ui) throw new Error('GraphUiContext missing')
  return ui
}

/** A question gets its own card once it has an answer; until then it is a dot in its parent's card. */
export const isCard = (n: GraphNode) => n.origin === 'root' || n.answer !== null

/** The children shown as follow-up dots: suggested questions (seeds, LLM follow-ups) and unanswered ones. */
export const isDot = (n: GraphNode) => n.origin === 'template' || n.origin === 'llm' || n.answer === null

/** Shortest question the backend accepts. */
export const MIN_QUESTION = 3
