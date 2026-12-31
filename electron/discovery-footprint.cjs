const { Worker, parentPort, workerData } = require('node:worker_threads')

/** Fractional Web Mercator tile coordinates. Caller validates the geographic extent first. */
function projectBounds(bounds, zoom) {
  const scale = 2 ** zoom
  const x = longitude => (longitude + 180) / 360 * scale
  const y = latitude => (1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * scale
  return { west: x(bounds.west), east: x(bounds.east), north: y(bounds.north), south: y(bounds.south) }
}

/** All intersecting source pixels count, including partially visible edge pixels. */
function inspect({ bitmap, width }, bounds, tile, requested) {
  if (![256, 512].includes(width) || !(bitmap instanceof Uint8Array) || bitmap.length !== width * width * 4) {
    throw new Error('Invalid map bitmap.')
  }
  const view = projectBounds(bounds, tile.z)
  const scale = 2 ** (requested.z - tile.z)
  const x0 = (Math.max(requested.x / scale, view.west) - tile.x) * width
  const x1 = (Math.min((requested.x + 1) / scale, view.east) - tile.x) * width
  const y0 = (Math.max(requested.y / scale, view.north) - tile.y) * width
  const y1 = (Math.min((requested.y + 1) / scale, view.south) - tile.y) * width
  const left = Math.floor(x0), right = Math.ceil(x1)
  const top = Math.floor(y0), bottom = Math.ceil(y1)
  let opaque = true
  let visible = false
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4
      opaque &&= bitmap[i + 3] === 255
      visible ||= bitmap[i + 3] > 0
    }
  }
  if (!visible) return { status: 'missing' }
  if (!opaque) return { status: 'partial' }
  // Only fully visible pixels can establish detail. Even a fractional
  // overlap still counts for transparency above and voids below.
  const innerLeft = Math.max(1, Math.ceil(x0)), innerTop = Math.max(1, Math.ceil(y0))
  const innerRight = Math.min(width - 1, Math.floor(x1)), innerBottom = Math.min(width - 1, Math.floor(y1))
  // Two source pixels at standard density can be a sheet seam. Neither
  // visible detail nor the surrounding tile may rely on this rim.
  const rim = 2 * width / 256
  const startX = Math.max(rim, innerLeft), endX = Math.min(width - rim, innerRight)
  const startY = Math.max(rim, innerTop), endY = Math.min(width - rim, innerBottom)
  if (hasDetail(bitmap, width, startX, startY, endX, endY)) {
    if (overlapsFlatPatch(bitmap, width, left, top, right, bottom)) return { status: 'uncertain' }
    // Measure fractions of a tile so mixed 256/512 imagery has equal weight.
    return { status: 'complete', area: (endX - startX) * (endY - startY) / (width * width) }
  }
  // A corner of water or woodland may have no lines in the visible pixels.
  // Never infer coverage from a solid tile, a neutral fill or a fallback crop.
  const area = (right - left) * (bottom - top) / (width * width)
  // Allow neutral linework on a coloured background, never a neutral
  // background with a coloured fringe. Count every touched pixel.
  if (scale !== 1 || area > 0.5) return { status: 'uncertain' }
  let balance = 0, interior = 0
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const vote = isNeutral(bitmap, (y * width + x) * 4) ? -1 : 1
      balance += vote
      if (x >= innerLeft && x < innerRight && y >= innerTop && y < innerBottom) interior += vote
    }
  }
  const coloured = balance > 0 && (innerRight <= innerLeft || innerBottom <= innerTop || interior > 0)
  if (!coloured && !hasNarrowLinework(bitmap, width, left, top, right, bottom, rim)) return { status: 'uncertain' }
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] !== 255) return { status: 'uncertain' }
  }
  return hasDetail(bitmap, width, rim, rim, width - rim, width - rim) &&
    !overlapsFlatPatch(bitmap, width, 0, 0, width, width) ? { status: 'supported-edge', area } : { status: 'uncertain' }
}

/** For tiny paper clips require three separate contrasting neutral pairs
 * along the strip. A straight seam across its width cannot supply them.
 * This can only support an edge, never establish detail for the view. */
function hasNarrowLinework(bitmap, width, left, top, right, bottom, rim) {
  const vertical = bottom - top >= right - left
  const length = Math.max(right - left, bottom - top)
  const thickness = Math.min(right - left, bottom - top)
  if (thickness > rim + 2) return false
  let pairs = 0, firstPosition = 0, repeated = false
  for (let line = 0; line < thickness; line++) {
    let previous = -1, lastPair = -1
    for (let n = 0; n < length; n++) {
      const x = left + (vertical ? line : n), y = top + (vertical ? n : line)
      const i = (y * width + x) * 4
      if (!isNeutral(bitmap, i)) { previous = -1; continue }
      const tone = (bitmap[i] + bitmap[i + 1] + bitmap[i + 2]) / 3
      if (previous >= 0 && Math.abs(tone - previous) > NEUTRAL_DRIFT) {
        // A single perpendicular border repeats at the same offset on every line.
        firstPosition ||= n
        repeated ||= n !== firstPosition
        if (n - lastPair > 1) { pairs++; lastPair = n }
        if (pairs >= 3 && repeated) return true
      }
      previous = tone
    }
  }
  return false
}

// Reserve roughly 5% of the 8-bit channel range for drift in neutral fills.
const NEUTRAL_DRIFT = 12

/** Treat paper tints and near-black fills as neutral regardless of hue. */
function isNeutral(bitmap, i) {
  const a = bitmap[i], b = bitmap[i + 1], c = bitmap[i + 2]
  return Math.max(a, b, c) - Math.min(a, b, c) <= NEUTRAL_DRIFT
}

/** Require 16 disjoint pairs, scaling down for tiny clips where that many may not fit. */
function hasDetail(bitmap, width, left, top, right, bottom) {
  if (right - left < 2 || bottom - top < 2) return false
  const pixels = (right - left) * (bottom - top)
  // For small clips ask half the pixels to participate, never fewer than three pairs.
  const required = Math.max(3, Math.min(16, Math.floor(pixels / 4)))
  // Keep identical unmatched pixels available for separate pairs. Otherwise
  // a horizontal stroke counts once while a vertical stroke counts per row.
  let first = 0, unmatched = 0, pairs = 0
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4
      if (!unmatched) { first = i; unmatched = 1; continue }
      const difference = Math.max(Math.abs(bitmap[i] - bitmap[first]),
        Math.abs(bitmap[i + 1] - bitmap[first + 1]), Math.abs(bitmap[i + 2] - bitmap[first + 2]))
      if (!difference) { unmatched++; continue }
      if (difference <= NEUTRAL_DRIFT && isNeutral(bitmap, i) && isNeutral(bitmap, first)) continue
      if (++pairs === required) return true
      unmatched--
    }
  }
  return false
}

/**
 * Withhold certainty on broad black or white fills without erasing any artwork.
 * Smaller white patches occur throughout ordinary map text and road markings.
 * Look beyond the viewport clip so zooming into a fill edge cannot hide it.
 * This is a warning heuristic, never proof that every smaller feature exists.
 */
function overlapsFlatPatch(bitmap, width, left, top, right, bottom) {
  // Match equal fractions of a map tile on both standard and high-density images.
  const whiteMin = 40 * width / 256, blackMin = 16 * width / 256
  // Every qualifying square must intersect at least one sampled row.
  // Cheaply avoid the full scan on ordinary artwork without broad solid runs.
  let possible = false
  for (let y = 0; !possible && y < width; y += blackMin) {
    let blackRun = 0, whiteRun = 0
    for (let i = y * width * 4; i < (y + 1) * width * 4; i += 4) {
      const grey = bitmap[i] === bitmap[i + 1] && bitmap[i] === bitmap[i + 2] && bitmap[i + 3] === 255
      blackRun = grey && bitmap[i] === 0 ? blackRun + 1 : 0
      whiteRun = grey && bitmap[i] === 255 ? whiteRun + 1 : 0
      if (blackRun >= blackMin || whiteRun >= whiteMin) { possible = true; break }
    }
  }
  if (!possible) return false
  const white = new Uint16Array(width + 1)
  const black = new Uint16Array(width + 1)
  for (let y = 0; y < Math.min(width, bottom + whiteMin - 1); y++) {
    let nwWhite = 0, nwBlack = 0
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      const r = bitmap[i]
      const grey = bitmap[i + 1] === r && bitmap[i + 2] === r && bitmap[i + 3] === 255
      const aboveWhite = white[x + 1], aboveBlack = black[x + 1]
      white[x + 1] = grey && r === 255 ? 1 + Math.min(nwWhite, aboveWhite, white[x]) : 0
      black[x + 1] = grey && r === 0 ? 1 + Math.min(nwBlack, aboveBlack, black[x]) : 0
      nwWhite = aboveWhite
      nwBlack = aboveBlack
      if (x >= left && y >= top &&
        ((white[x + 1] >= whiteMin && x < right + whiteMin - 1 && y < bottom + whiteMin - 1) ||
        (black[x + 1] >= blackMin && x < right + blackMin - 1 && y < bottom + blackMin - 1))) return true
    }
  }
  return false
}

/** Apply the same conservative checks to the preview and every generated detail tile. */
function inspectNativeTile(pixels) {
  let first = -1, distinct = false, opaque = true
  for (let i = 0; i < pixels.length; i++) {
    const pixel = pixels[i]
    if (pixel >>> 24 !== 255) opaque = false
    if (distinct && !opaque) break
    if (distinct || !(pixel >>> 24)) continue
    const rgb = pixel & 0xffffff
    if (first < 0) first = rgb
    if (rgb !== first) distinct = true
  }
  const complete = distinct && opaque &&
    !overlapsFlatPatch(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength), 256, 0, 0, 256, 256)
  return { first, distinct, complete }
}

if (parentPort && workerData === 'inspect-discovery') {
  parentPort.on('message', ({ image, bounds, tile, requested }) => parentPort.postMessage(inspect(image, bounds, tile, requested)))
}

/** Decode only tiles already validated by the reader. Electron nativeImage stays in the parent. */
function decodeBitmap(bytes) {
  const image = require('electron').nativeImage.createFromBuffer(Buffer.from(bytes))
  const { width, height } = image.getSize()
  if (width !== height) throw new Error('Invalid map tile size.')
  return { bitmap: image.toBitmap(), width }
}

/** One bounded bitmap in flight. A failed worker cannot produce a positive check. */
function createFootprintReader(decode = decodeBitmap, signal) {
  let worker
  let pending
  let failed = false
  function fail() {
    failed = true
    pending?.reject(new Error('Cannot inspect offline map pixels. Check View again.'))
    pending = null
  }
  signal?.addEventListener('abort', fail, { once: true })
  return {
    async check(bytes, bounds, tile, requested) {
      if (!worker) {
        worker = new Worker(__filename, { workerData: 'inspect-discovery' })
        worker.on('error', fail)
        worker.on('exit', fail)
        worker.on('message', result => {
          pending?.resolve(result)
          pending = null
        })
      }
      if (failed || pending) throw new Error('Cannot inspect offline map pixels. Check View again.')
      const image = decode(bytes)
      return new Promise((resolve, reject) => {
        pending = { resolve, reject }
        worker.postMessage({ image, bounds, tile, requested })
      })
    },
    close: () => {
      signal?.removeEventListener('abort', fail)
      return worker?.terminate()
    },
  }
}

module.exports = { createFootprintReader, projectBounds, inspectNativeTile }
