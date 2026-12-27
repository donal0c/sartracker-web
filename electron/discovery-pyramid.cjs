'use strict'
const proj4 = require('proj4')
const { deflateSync, crc32 } = require('node:zlib')
const { check } = require('./discovery-tiff.cjs')
const { inspectNativeTile } = require('./discovery-footprint.cjs')

const { ITM_PROJ: itm } = require('../shared/itm.mjs')
const geographic = proj4(itm, 'EPSG:4326')
const mercator = proj4('EPSG:3857', itm)
const circumference = 2 * Math.PI * 6378137

/** A rectangular map may include offshore margins beyond the coordinate entry envelope. */
function extent({ width, height, left, top, dx, dy }) {
  const right = left + width * dx
  const bottom = top - height * dy
  check(left >= 320000 && right <= 850000 && bottom >= 440000 && top <= 1050000,
    'The map falls outside the expected area for Ireland. Ask the supplier to check its position.')
  // The parallel at the top peaks at the central meridian. Longitudes at
  // both margins and all other latitude extrema occur at the corners.
  const outline = [[left, top], [right, top], [right, bottom], [left, bottom]].map(p => geographic.forward(p))
  const points = [...outline]
  if (left < 600000 && right > 600000) points.push(geographic.forward([600000, top]))
  const lon = points.map(p => p[0])
  const lat = points.map(p => p[1])
  const bounds = [Math.min(...lon), Math.min(...lat), Math.max(...lon), Math.max(...lat)]
  check(bounds.every(Number.isFinite))
  const [west, south, east, north] = bounds
  // Keep the ground spacing at or below source spacing even at the southern edge.
  const maxZoom = Math.ceil(Math.log2(circumference * Math.cos(south * Math.PI / 180) / (256 * Math.min(dx, dy))))
  check(maxZoom >= 8 && maxZoom <= 19, 'This map needs more detail than the desktop viewer can display.')
  const scale = 2 ** maxZoom
  const x = l => (l + 180) / 360 * scale
  const y = l => (1 - Math.asinh(Math.tan(l * Math.PI / 180)) / Math.PI) / 2 * scale
  const x0 = Math.floor(x(west)), x1 = Math.ceil(x(east)), y0 = Math.floor(y(north)), y1 = Math.ceil(y(south))
  const total = (x1 - x0) * (y1 - y0)
  check(total > 0 && total <= 2000000 && width * height <= 60000000000,
    'This map is too large to prepare here. Ask for a prepared package.')
  return { maxZoom, bounds, outline, x0, x1, y0, y1, total }
}

/** Cache at most 96 MiB of decoded blocks. Retain the current block on the inner loop. */
function sampler(image, { maxZoom }) {
  const { w, h, columns, width, height, left, top, dx, dy } = image
  const cache = new Map()
  const capacity = Math.min(4096, Math.floor(96 * 1024 ** 2 / (w * h * 4)))
  let current = -1, data
  const step = circumference / (256 * 2 ** maxZoom)
  // Project a 32 pixel mesh at pixel centres. The differential across one
  // span is tiny at Discovery scales. Both sides of a tile share the mesh.
  function point(px, py) {
    const [e, n] = mercator.forward([(px + 0.5) * step - circumference / 2, circumference / 2 - (py + 0.5) * step])
    check(Number.isFinite(e) && Number.isFinite(n))
    return [(e - left) / dx, (top - n) / dy]
  }
  return (tx, ty, output) => {
    const row = y => Array.from({ length: 9 }, (_, i) => point(tx * 256 + i * 32, ty * 256 + y))
    let upper = row(0)
    for (let v = 0; v < 256; v += 32) {
      const lower = row(v + 32)
      for (let j = 0; j < 32; j++) {
        const a = j / 32
        let sx = upper[0][0] * (1 - a) + lower[0][0] * a
        let sy = upper[0][1] * (1 - a) + lower[0][1] * a
        let index = (v + j) * 256
        for (let k = 1; k <= 8; k++) {
          const endX = upper[k][0] * (1 - a) + lower[k][0] * a
          const endY = upper[k][1] * (1 - a) + lower[k][1] * a
          const incrementX = (endX - sx) / 32, incrementY = (endY - sy) / 32
          for (let i = 0; i < 32; i++, index++, sx += incrementX, sy += incrementY) {
            if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue
            const x = sx | 0, y = sy | 0
            const col = x / w | 0, r = y / h | 0
            const id = r * columns + col
            if (current !== id) {
              current = id
              data = cache.get(id)
              if (!data) {
                if (cache.size >= capacity) cache.delete(cache.keys().next().value)
                data = image.block(id)
                cache.set(id, data)
              }
            }
            output[index] = data[(y - r * h) * w + x - col * w]
          }
          sx = endX
          sy = endY
        }
      }
      upper = lower
    }
  }
}

/** Preserve coverage through overviews, weighting RGB contributions by their visible area. */
function reduce(child, parent, start) {
  for (let row = 0; row < 128; row++) {
    for (let col = 0, i = row * 512; col < 128; col++, i += 2) {
      const a = child[i], b = child[i + 1], c = child[i + 256], d = child[i + 257]
      const index = start + row * 256 + col
      if (a === b && b === c && c === d) { parent[index] = a; continue }
      const wa = a >>> 24, wb = b >>> 24, wc = c >>> 24, wd = d >>> 24
      const sum = wa + wb + wc + wd
      if (!sum) continue
      let value = Math.max(1, Math.round(sum / 4)) << 24
      for (let s = 0; s <= 16; s += 8) {
        value |= Math.round(((a >>> s & 255) * wa + (b >>> s & 255) * wb +
          (c >>> s & 255) * wc + (d >>> s & 255) * wd) / sum) << s
      }
      parent[index] = value
    }
  }
}

/** Frame PNG chunks with a checksum covering type and body. */
function chunk(type, data) {
  const b = Buffer.allocUnsafe(data.length + 12)
  b.writeUInt32BE(data.length)
  b.write(type, 4)
  data.copy(b, 8)
  b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4)
  return b
}

/** Lossless palette when possible. No colour key, including white and black. */
function encoder() {
  const ids = new Uint16Array(1024), keys = new Uint32Array(1024)
  const rgb = Buffer.alloc(768), alpha = Buffer.alloc(256)
  const indexed = Buffer.alloc(257 * 256), full = Buffer.alloc(1025 * 256)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(256)
  header.writeUInt32BE(256, 4)
  header[8] = 8
  const signature = Buffer.from('89504e470d0a1a0a', 'hex')
  const end = chunk('IEND', Buffer.alloc(0))
  return pixels => {
    ids.fill(0)
    let count = 0, visible = false
    for (let i = 0; i < 65536; i++) {
      const color = pixels[i]
      if (color >>> 24) visible = true
      let slot = Math.imul(color, 2654435761) >>> 22
      while (ids[slot] && keys[slot] !== color) slot = (slot + 1) & 1023
      if (!ids[slot]) {
        if (count === 256) { count++; break }
        rgb[count * 3] = color
        rgb[count * 3 + 1] = color >>> 8
        rgb[count * 3 + 2] = color >>> 16
        alpha[count] = color >>> 24
        keys[slot] = color
        ids[slot] = ++count
      }
      indexed[i + (i >>> 8) + 1] = ids[slot] - 1
    }
    const parts = [signature]
    header[9] = count <= 256 ? 3 : 6
    parts.push(chunk('IHDR', header))
    if (count <= 256) {
      parts.push(chunk('PLTE', rgb.subarray(0, count * 3)), chunk('tRNS', alpha.subarray(0, count)))
    } else {
      for (let i = 0; i < 65536; i++) {
        if (pixels[i] >>> 24) visible = true
        full.writeUInt32LE(pixels[i], i * 4 + (i >>> 8) + 1)
      }
    }
    if (!visible) return null
    parts.push(chunk('IDAT', deflateSync(count <= 256 ? indexed : full, { level: 2 })), end)
    return Buffer.concat(parts)
  }
}

/** Walk depth-first, retaining just one scratch tile per zoom and no external overview files. */
function buildPyramid(image, plan, put, progress) {
  const sample = sampler(image, plan)
  const encode = encoder()
  const { x0, y0, x1, y1, maxZoom } = plan
  const tiles = Array.from({ length: maxZoom + 1 }, () => new Uint32Array(65536))
  let completed = 0
  function visit(z, x, y) {
    const span = 2 ** (maxZoom - z)
    if (x * span >= x1 || y * span >= y1 || (x + 1) * span <= x0 || (y + 1) * span <= y0) return null
    const pixels = tiles[z]
    pixels.fill(0)
    if (z === maxZoom) {
      sample(x, y, pixels)
      progress(++completed)
    } else {
      for (let i = 0; i < 4; i++) {
        const col = i % 2, row = i >> 1
        const child = visit(z + 1, x * 2 + col, y * 2 + row)
        if (child) reduce(child, pixels, row * 32768 + col * 128)
      }
    }
    const bytes = encode(pixels)
    if (bytes) put(z, x, y, bytes, pixels)
    return bytes ? pixels : null
  }
  const span = 2 ** (maxZoom - 8)
  for (let x = Math.floor(x0 / span); x * span < x1; x++) {
    for (let y = Math.floor(y0 / span); y * span < y1; y++) visit(8, x, y)
  }
  check(completed === plan.total)
}
/** Spread samples across the extent. Limit repeated reads on large and full-width blocks. */
function sampleMap(image, plan) {
  const sample = sampler(image, plan)
  const encode = encoder()
  const pixels = new Uint32Array(65536)
  const side = image.columns === 1 || image.w * image.h > 512 ** 2 ? 3 : 7
  const cols = Math.min(side, plan.x1 - plan.x0), rows = Math.min(side, plan.y1 - plan.y0)
  const sampled = rows * cols
  let best = 0, artwork = null, bytes = 0, uncertain = 0
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    const fy = (y + 0.5) / rows, fx = (x + 0.5) / cols
    pixels.fill(0)
    sample(Math.floor(plan.x0 + (plan.x1 - plan.x0) * fx), Math.floor(plan.y0 + (plan.y1 - plan.y0) * fy), pixels)
    if (!inspectNativeTile(pixels).complete) uncertain++
    const png = encode(pixels)
    if (png) {
      bytes += png.length
      if (png.length > best) {
        best = png.length
        artwork = png.toString('base64')
      }
    }
  }
  // Several small PNGs share a page. Allow for indexes and overview tiles
  // (roughly one third more tiles), whose blended colours can cost much more
  // than the indexed detail. This is a planning estimate, never a disk gate.
  const mean = bytes / sampled
  const estimate = Math.max(1_048_576, Math.ceil(plan.total * (mean * 1.6 + Math.min(mean * 1.2, 8192))))
  return { estimate, artwork, sampled, uncertain }
}

module.exports = { extent, buildPyramid, sampleMap }
