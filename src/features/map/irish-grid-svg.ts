import type { Map as MapLibreMap } from 'maplibre-gl'
import type { GridLine } from './irish-grid'

type Point = [number, number]
const SVG = 'http://www.w3.org/2000/svg'

/** Clip a segment to a clockwise geographic footprint before projecting. At high zoom and
 * pitch even the next kilometre can be behind the camera and project to the wrong side. */
function clip(a: Point, b: Point, corners: Point[]): [Point, Point] | null {
  let start = 0, end = 1
  for (const [i, [x, y]] of corners.entries()) {
    const [u, v] = corners[(i + 1) % corners.length]!
    const distance = ([lon, lat]: Point) => (lon - x) * (v - y) - (lat - y) * (u - x)
    const da = distance(a), db = distance(b)
    if (da < 0 && db < 0) return null
    if (da < 0) start = Math.max(start, da / (da - db))
    if (db < 0) end = Math.min(end, da / (da - db))
    if (start >= end) return null
  }
  const along = (t: number): Point => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
  return [along(start), along(end)]
}

/** Draw a pointer-transparent sheet in CSS pixels. Keep labels horizontal at every bearing. */
export function drawGrid(map: MapLibreMap, lines: GridLine[]) {
  const svg = document.createElementNS(SVG, 'svg')
  svg.dataset.testid = 'irish-grid'
  svg.setAttribute('aria-label', 'Irish Grid · 1 km · TM65')
  svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden'
  const {clientWidth: w, clientHeight: h} = map.getCanvas()
  const corners: Point[] = [[-4,-4], [w+4,-4], [w+4,h+4], [-4,h+4]]
  const footprint = corners.map(point => map.unproject(point).toArray())
  // Screen Y increases downwards, so reverse the order for the label inset.
  const bottom = h - (map.getContainer().closest('[data-testid="mission-replay-map"]') ? 40 : 92)
  const inset: Point[] = [[27,11], [27,bottom], [w-27,bottom], [w-27,11]]
  const placed: Point[] = []
  const labels: SVGTextElement[] = []
  for (const {axis, km, label, points} of lines) {
    const commands: string[] = []
    const candidates: Point[] = []
    for (let i = 1; i < points.length; i++) {
      const segment = clip(points[i-1]!, points[i]!, footprint)
      if (!segment) continue
      const {x, y} = map.project(segment[0]), {x: u, y: v} = map.project(segment[1])
      if (![x,y,u,v].every(Number.isFinite)) throw new RangeError('Invalid Irish Grid projection.')
      commands.push('M' + x + ' ' + y + 'L' + u + ' ' + v)
      const ends = clip([x,y], [u,v], inset)
      if (ends) candidates.push(...ends.filter(([a,b]) => Math.min(a-27,w-27-a,b-11,bottom-b) < 0.01))
    }
    if (!commands.length) continue
    const path = document.createElementNS(SVG, 'path')
    const halo = document.createElementNS(SVG, 'path')
    halo.setAttribute('d', commands.join(' '))
    halo.setAttribute('stroke', 'white')
    halo.setAttribute('stroke-opacity', '0.38')
    halo.setAttribute('stroke-width', '2.5')
    svg.append(halo)
    path.dataset.axis = axis
    path.dataset.km = String(km)
    path.setAttribute('d', commands.join(' '))
    path.setAttribute('stroke', '#12538b')
    path.setAttribute('stroke-opacity', '0.68')
    path.setAttribute('stroke-width', '1.2')
    svg.append(path)
    // Prefer top and left. Avoid controls, nearby labels and operational symbols at the edge.
    candidates.sort(([x,y],[u,v]) => axis === 'E' ? y-v : x-u)
    for (const [x,y] of candidates) {
      if ((y < 115 && ((y > 12 && x < 290) || x > w-70)) || (y > h-155 && x < 280)) continue
      if (placed.some(([a,b]) => Math.abs(a-x) < 49 && Math.abs(b-y) < 21)) continue
      if (map.queryRenderedFeatures([[x-22,y-9],[x+22,y+9]]).some(f => ['symbol','circle'].includes(f.layer.type))) continue
      const text = document.createElementNS(SVG, 'text')
      text.setAttribute('x', String(x))
      text.setAttribute('y', String(y + 4))
      text.style.cssText = 'font:bold 13px monospace;text-anchor:middle;fill:#073966;stroke:white;stroke-width:3;paint-order:stroke;stroke-linejoin:round'
      text.textContent = label
      labels.push(text)
      placed.push([x,y])
      break
    }
  }
  svg.append(...labels)
  return svg
}
