// Drawing of one parent -> child arrow (see EdgeShape): a dot at the parent's port, the route,
// and an arrowhead into the child.
import { SVGContainer, useEditor, useValue } from 'tldraw'

const COLOR = '#8c959f'

/** Zoomed out, lines thicken so they stay about 1.3 px on screen and the hierarchy stays visible. */
export function Edge({ points: pts }: { points: { x: number; y: number }[] }) {
  const editor = useEditor()
  const k = useValue('edge scale', () => Math.max(1, 0.65 / editor.getZoomLevel()), [editor]) // 1 at normal zoom
  if (pts.length < 2) return null
  {
    const d = `M${pts.map((p) => `${p.x},${p.y}`).join(' L')}`
    const end = pts[pts.length - 1]
    const before = pts[pts.length - 2]
    const len = Math.hypot(end.x - before.x, end.y - before.y) || 1
    const ux = (end.x - before.x) / len, uy = (end.y - before.y) / len
    const size = 9 * k
    const head = [
      [end.x, end.y],
      [end.x - ux * size - uy * size * 0.55, end.y - uy * size + ux * size * 0.55],
      [end.x - ux * size + uy * size * 0.55, end.y - uy * size - ux * size * 0.55],
    ].map((p) => p.join(',')).join(' ')
    return (
      <SVGContainer>
        <path d={d} fill="none" stroke={COLOR} strokeWidth={2 * k} strokeLinejoin="round" />
        <polygon points={head} fill={COLOR} />
        <circle cx={pts[0].x} cy={pts[0].y} r={4 * k} fill="#fff" stroke={COLOR} strokeWidth={2 * k} />
      </SVGContainer>
    )
  }
}
