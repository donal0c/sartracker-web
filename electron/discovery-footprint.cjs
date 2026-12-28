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
  const left = Math.floor((Math.max(requested.x / scale, view.west) - tile.x) * width)
  const right = Math.ceil((Math.min((requested.x + 1) / scale, view.east) - tile.x) * width)
  const top = Math.floor((Math.max(requested.y / scale, view.north) - tile.y) * width)
  const bottom = Math.ceil((Math.min((requested.y + 1) / scale, view.south) - tile.y) * width)
  let opaque = true
  let visible = false
  let varied = false
  const first = (top * width + left) * 4
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4
      opaque &&= bitmap[i + 3] === 255
      visible ||= bitmap[i + 3] > 0
      varied ||= bitmap[i] !== bitmap[first] || bitmap[i + 1] !== bitmap[first + 1] || bitmap[i + 2] !== bitmap[first + 2]
    }
  }
  if (!visible) return 'missing'
  if (!opaque) return 'partial'
  return varied && !overlapsFlatPatch(bitmap, width, left, top, right, bottom) ? 'complete' : 'uncertain'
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
