// Parent -> child arrow drawn exactly along a computed route (see mindmap.ts routeEdges), with a
// dot at the parent's connection point and an arrowhead into the child. The canvas therefore
// shows precisely the geometry experiment D1 measures. Points are in page coordinates; the
// shape itself sits at (0, 0).
import { Polyline2d, SVGContainer, ShapeUtil, T, Vec, type TLShape } from 'tldraw'

export const PAPER_EDGE = 'paper-edge'

declare module 'tldraw' {
  export interface TLGlobalShapePropsMap {
    [PAPER_EDGE]: { points: { x: number; y: number }[] }
  }
}

export type PaperEdgeShape = TLShape<typeof PAPER_EDGE>

const COLOR = '#8c959f'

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
    const pts = shape.props.points
    if (pts.length < 2) return null
    const d = `M${pts.map((p) => `${p.x},${p.y}`).join(' L')}`
    const end = pts[pts.length - 1]
    const before = pts[pts.length - 2]
    const len = Math.hypot(end.x - before.x, end.y - before.y) || 1
    const ux = (end.x - before.x) / len, uy = (end.y - before.y) / len
    const size = 9
    const head = [
      [end.x, end.y],
      [end.x - ux * size - uy * size * 0.55, end.y - uy * size + ux * size * 0.55],
      [end.x - ux * size + uy * size * 0.55, end.y - uy * size - ux * size * 0.55],
    ].map((p) => p.join(',')).join(' ')
    return (
      <SVGContainer>
        <path d={d} fill="none" stroke={COLOR} strokeWidth={2} strokeLinejoin="round" />
        <polygon points={head} fill={COLOR} />
        <circle cx={pts[0].x} cy={pts[0].y} r={4} fill="#fff" stroke={COLOR} strokeWidth={2} />
      </SVGContainer>
    )
  }

  getIndicatorPath(shape: PaperEdgeShape) {
    const path = new Path2D()
    shape.props.points.forEach((p, i) => (i ? path.lineTo(p.x, p.y) : path.moveTo(p.x, p.y)))
    return path
  }
}
