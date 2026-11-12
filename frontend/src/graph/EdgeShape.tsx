// Parent -> child arrow drawn exactly along a computed route (see mindmap.ts routeEdges), with a
// dot at the parent's connection point and an arrowhead into the child. The canvas therefore
// shows precisely the geometry experiment D1 measures. Points are in page coordinates; the
// shape itself sits at (0, 0).
import { Polyline2d, ShapeUtil, T, Vec, type TLShape } from 'tldraw'
import { Edge } from './EdgeLine'

export const PAPER_EDGE = 'paper-edge'

declare module 'tldraw' {
  export interface TLGlobalShapePropsMap {
    [PAPER_EDGE]: { points: { x: number; y: number }[] }
  }
}

export type PaperEdgeShape = TLShape<typeof PAPER_EDGE>

export class PaperEdgeShapeUtil extends ShapeUtil<PaperEdgeShape> {
  static override type = PAPER_EDGE
  static override props = { points: T.arrayOf(T.object({ x: T.number, y: T.number })) }

  getDefaultProps(): PaperEdgeShape['props'] {
    return { points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }
  }

  override canResize() {
    return false
  }

  override canBind() {
    return false
  }

  override hideRotateHandle() {
    return true
  }

  override hideResizeHandles() {
    return true
  }

  getGeometry(shape: PaperEdgeShape) {
    return new Polyline2d({ points: shape.props.points.map((p) => new Vec(p.x, p.y)) })
  }

  component(shape: PaperEdgeShape) {
    return <Edge points={shape.props.points} />
  }

  getIndicatorPath(shape: PaperEdgeShape) {
    const path = new Path2D()
    shape.props.points.forEach((p, i) => (i ? path.lineTo(p.x, p.y) : path.moveTo(p.x, p.y)))
    return path
  }
}
