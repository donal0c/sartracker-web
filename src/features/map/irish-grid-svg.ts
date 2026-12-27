import type { Map as MapLibreMap } from 'maplibre-gl'
import type { GridLine } from './irish-grid'

type Point = [number, number]
const SVG = 'http://www.w3.org/2000/svg'

/** Map Tools stacks below Maps on a narrow pane and the tracking alarm can wrap. */
export function gridControls(map: MapLibreMap) {
  const container = map.getContainer()
  const scope = container.closest('.ws-map-area') ?? container
  return scope.querySelectorAll<HTMLElement>([
    '.ws-alarm-slot', '.sar-control-dock', '.maplibregl-ctrl', '.ws-exceptions',
    '.sar-map-scale', '.sar-instrument-strip', '.sar-gpx-map-coverage-notice',
    '[data-testid="map-degraded-alert"]', '[data-testid="focus-mode-coordinate-mirror"]',
  ].join(','))
}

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
  const canvas = map.getCanvas().getBoundingClientRect()
  // Pad both the canvas and the controls by half a label including its white keyline.
  const inset = rectangle(27, 14, w-27, h-14)
  const controls = [...gridControls(map)].map(el => el.getBoundingClientRect())
    .filter(box => box.height && box.width)
    .map(box => rectangle(box.left-canvas.left-27, box.top-canvas.top-14,
      box.right-canvas.left+27, box.bottom-canvas.top+14))
  const boundaries = [inset, ...controls]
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
      // The visible line can end at a control instead of the outer edge.
      for (const boundary of boundaries) {
        const ends = clip([x,y], [u,v], boundary)
        if (ends) candidates.push(...ends.filter(point => Math.abs(distanceInside(point, boundary)) < 0.01))
      }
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
    candidates.sort((a,b) => Math.round(distanceInside(a,inset)-distanceInside(b,inset)) || (axis === 'E' ? a[1]-b[1] : a[0]-b[0]))
    for (const point of candidates) {
      if (distanceInside(point,inset) < -0.01 || controls.some(box => distanceInside(point,box) > 0.01)) continue
      const [x,y] = point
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

/** Screen Y increases downwards, so reverse winding for screen-space clipping. */
function rectangle(left: number, top: number, right: number, bottom: number): Point[] {
  return [[left,top], [left,bottom], [right,bottom], [right,top]]
}

/** Signed clearance to the closest side, negative for points outside. */
function distanceInside([x,y]: Point, box: Point[]) {
  const [left, top] = box[0]!, [right, bottom] = box[2]!
  return Math.min(x-left, right-x, y-top, bottom-y)
}
