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
  return varied ? 'complete' : 'uncertain'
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
function createFootprintReader(decode = decodeBitmap) {
  let worker
  let pending
  let failed = false
  function fail() {
    failed = true
    pending?.reject(new Error('Cannot inspect offline map pixels. Check View again.'))
    pending = null
  }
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
    close: () => worker?.terminate(),
  }
}

module.exports = { createFootprintReader, projectBounds }
