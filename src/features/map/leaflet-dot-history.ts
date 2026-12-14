import L from 'leaflet'

import type { DotBlock } from '../tracking/exact-dot-history'
import { createDeviceColor } from '../tracking/tracking-color'
import { reportDotHistoryFailure } from '../tracking/sync-dot-history'

export const HISTORY_PANE = 'sarHistoryDots'
const projected = new WeakMap<DotBlock, { xy: Float64Array; bounds: L.Bounds }>()

/** Project once at zoom zero using the fallback map's own CRS. */
function project(block: DotBlock) {
  const cached = projected.get(block)
  if (cached) return cached
  const xy = new Float64Array(block.xy.length)
  const bounds = L.bounds([])
  for (let i = 0; i < xy.length; i += 2) {
    const point = L.CRS.EPSG3857.latLngToPoint(L.latLng(block.xy[i + 1]!, block.xy[i]!), 0)
    bounds.extend(point)
    xy[i] = point.x
    xy[i + 1] = point.y
  }
  const result = { xy, bounds }
  projected.set(block, result)
  return result
}

/** One tile canvas per visible tile instead of one interactive layer per fix. */
export class LeafletDotHistory extends L.GridLayer {
  private readonly blocks: readonly DotBlock[]
  private readonly radius: number
  private readonly colors: Readonly<Record<string, string>>

  constructor(blocks: readonly DotBlock[], radius: number, colors: Readonly<Record<string, string>>) {
    super({ pane: HISTORY_PANE, noWrap: true, keepBuffer: 0, zIndex: 0 })
    this.blocks = blocks
    this.radius = radius
    this.colors = colors
  }

  /** Draw tile edges with a margin so circles are continuous across seams. */
  override createTile(coords: L.Coords): HTMLCanvasElement {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = this.getTileSize().x
    canvas.style.pointerEvents = 'none'
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      reportDotHistoryFailure()
      return canvas
    }
    const scale = 2 ** coords.z
    const left = coords.x * canvas.width
    const top = coords.y * canvas.height
    const margin = this.radius + 2
    const area = L.bounds(
      L.point((left - margin) / scale, (top - margin) / scale),
      L.point((left + canvas.width + margin) / scale, (top + canvas.height + margin) / scale),
    )
    ctx.strokeStyle = '#020617'
    ctx.lineWidth = 2
    // Leaflet paints at rounded layer pixels. Suppress only repeated paint
    // in the same pixel for the same device, keeping the exact coordinates
    // for the next zoom. Reuse one tile-sized buffer across devices.
    const side = Math.ceil(canvas.width + margin * 2 + 2)
    const seen = new Uint32Array(side * side)
    let device: string | null = null
    let serial = 0
    for (const block of this.blocks) {
      const { xy, bounds } = project(block)
      if (!area.intersects(bounds)) continue
      if (device !== block.device) {
        device = block.device
        serial++
      }
      ctx.fillStyle = this.colors[block.device] ?? createDeviceColor(block.device)
      ctx.beginPath()
      for (let i = 0; i < xy.length; i += 2) {
        const x = xy[i]! * scale - left
        const y = xy[i + 1]! * scale - top
        if (x < -margin || x > canvas.width + margin || y < -margin || y > canvas.height + margin) continue
        const pixel = Math.round(x + margin) + Math.round(y + margin) * side
        if (seen[pixel] === serial) continue
        seen[pixel] = serial
        ctx.moveTo(x + this.radius, y)
        ctx.arc(x, y, this.radius, 0, 2 * Math.PI)
      }
      ctx.stroke()
      ctx.fill()
    }
    return canvas
  }
}
