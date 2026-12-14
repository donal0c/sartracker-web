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

/** Draw the filled and outlined disk one scanline at a time. Pixel spans are
 * precomputed once per radius, so overlapping circles do not form giant paths. */
function diskRows(radius: number) {
  const rows = []
  for (let dy = -Math.floor(radius); dy <= radius; dy++) {
    rows.push({ dy, dx: Math.floor(Math.sqrt(radius * radius - dy * dy)) })
  }
  return rows
}

/** Use the platform's native byte order for a solid RGBA canvas pixel. */
function rgba(color: string) {
  const hex = Number.parseInt(color.slice(1), 16)
  return new Uint32Array(new Uint8Array([hex >>> 16, hex >>> 8, hex, 255]).buffer)[0]!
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

  /** Immutable geometry lets unrelated overlays and pending polls reuse these tiles. */
  matches(blocks: readonly DotBlock[], radius: number, colors: Readonly<Record<string, string>>): boolean {
    return this.radius === radius && this.blocks.length === blocks.length &&
      blocks.every((block, i) => this.blocks[i] === block && this.colors[block.device] === colors[block.device])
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
    const image = ctx.createImageData(canvas.width, canvas.height)
    const pixels = new Uint32Array(image.data.buffer)
    const width = canvas.width
    const height = canvas.height
    const outer = diskRows(this.radius + 1)
    const inner = diskRows(this.radius)
    const edge = rgba('#020617')
    // Leaflet itself rounds layer pixels. Resolve each stored coordinate
    // again at every zoom, and paint identical device pixels just once.
    const side = Math.ceil(width + margin * 2 + 2)
    const seen = new Uint32Array(side * side)
    let centers = new Int16Array(0)
    let device: string | null = null
    let serial = 0
    const paint = (rows: ReturnType<typeof diskRows>, color: number, length: number) => {
      for (let i = 0; i < length; i += 2) {
        let leftEdge = centers[i]!
        let rightEdge = leftEdge
        const y = centers[i + 1]!
        // Adjacent centres on the same row have overlapping disk spans.
        // Paint their exact union, stopping at any missing pixel.
        while (i + 2 < length && centers[i + 3] === y) {
          const next = centers[i + 2]!
          if (next === rightEdge + 1) rightEdge = next
          else if (next === leftEdge - 1) leftEdge = next
          else break
          i += 2
        }
        for (const { dx, dy } of rows) {
          const line = y + dy
          if (line < 0 || line >= height) continue
          const end = line * width + Math.min(width, rightEdge + dx + 1)
          for (let p = line * width + Math.max(0, leftEdge - dx); p < end; p++) pixels[p] = color
        }
      }
    }
    for (const block of this.blocks) {
      const { xy, bounds } = project(block)
      if (!area.intersects(bounds)) continue
      if (centers.length < xy.length) centers = new Int16Array(xy.length)
      if (device !== block.device) {
        device = block.device
        serial++
      }
      let length = 0
      for (let i = 0; i < xy.length; i += 2) {
        const x = Math.round(xy[i]! * scale - left)
        const y = Math.round(xy[i + 1]! * scale - top)
        if (x < -margin || x > width + margin || y < -margin || y > height + margin) continue
        const pixel = x + Math.ceil(margin) + (y + Math.ceil(margin)) * side
        if (seen[pixel] === serial) continue
        seen[pixel] = serial
        centers[length++] = x
        centers[length++] = y
      }
      paint(outer, edge, length)
      paint(inner, rgba(this.colors[block.device] ?? createDeviceColor(block.device)), length)
    }
    ctx.putImageData(image, 0, 0)
    return canvas
  }
}
