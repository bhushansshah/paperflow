import { createContext, useContext } from 'react'
import type { GraphNode, NodeAction } from '../api'

// Node content lives in React state (from the backend); tldraw shapes only store the
// node id and size. Shape components read the rest through this context.
export interface GraphUi {
  nodes: Map<string, GraphNode>
  headline: string | null // one-sentence summary of the paper, shown on the root box
  childCount: (nodeId: string) => number
  pending: Map<string, string> // nodeId -> what is running ("Answering…")
  runAction: (node: GraphNode, action: NodeAction) => void
  openPdfPage: (page: number) => void
  reportHeight: (nodeId: string, height: number) => void
}

export const GraphUiContext = createContext<GraphUi | null>(null)

export function useGraphUi(): GraphUi {
  const ui = useContext(GraphUiContext)
  if (!ui) throw new Error('GraphUiContext missing')
  return ui
}
