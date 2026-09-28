import { HTMLContainer, Rectangle2d, ShapeUtil, T, type TLShape } from 'tldraw'
import { NODE_WIDTH } from './layout'
import { NodeCard } from './NodeCard'

export const PAPER_NODE = 'paper-node'

declare module 'tldraw' {
  export interface TLGlobalShapePropsMap {
    [PAPER_NODE]: { w: number; h: number; nodeId: string }
  }
}

export type PaperNodeShape = TLShape<typeof PAPER_NODE>

export class PaperNodeShapeUtil extends ShapeUtil<PaperNodeShape> {
  static override type = PAPER_NODE
  static override props = { w: T.number, h: T.number, nodeId: T.string }

  getDefaultProps(): PaperNodeShape['props'] {
    return { w: NODE_WIDTH, h: 120, nodeId: '' }
  }

  override canResize() {
    return false
  }

  // Keep off-screen boxes rendered: they measure their own height for the layout,
  // and a culled (hidden) box would report 0.
  override canCull() {
    return false
  }

  override hideResizeHandles() {
    return true
  }

  override hideRotateHandle() {
    return true
  }

  getGeometry(shape: PaperNodeShape) {
    return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: true })
  }

  component(shape: PaperNodeShape) {
    return (
      <HTMLContainer>
        <NodeCard nodeId={shape.props.nodeId} />
      </HTMLContainer>
    )
  }

  getIndicatorPath(shape: PaperNodeShape) {
    const path = new Path2D()
    path.roundRect(0, 0, shape.props.w, shape.props.h, 10)
    return path
  }
}
