'use strict'
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const { Worker, workerData, parentPort } = require('node:worker_threads')
const { openRaster, snapshot, check, DiscoveryError } = require('./discovery-tiff.cjs')
const { extent, buildPyramid, sampleMap } = require('./discovery-pyramid.cjs')
const { overlapsFlatPatch } = require('./discovery-footprint.cjs')

const FAILED = 'Discovery: Could not read the colour map or write the local copy. Check the drive, file and disk space.'
const CHANGED = 'The map changed. Choose the file again.'

/** Keep a conservative, bounded index of varied native tiles. Never certify a gap from a coarse parent. */
function detailIndex(plan, replacing) {
  const cells = new Uint8Array(plan.total)
  let varied = 0
  let first = -1
  let multiple = false
  function record(x, y, pixels) {
    let colour = -1
    let opaque = true
    let distinct = false
    for (let i = 0; i < pixels.length; i++) {
      const pixel = pixels[i]
      if (pixel >>> 24 !== 255) opaque = false
      if (distinct || !(pixel >>> 24)) continue
      const rgb = pixel & 0xffffff
      if (first < 0) first = rgb
      if (rgb !== first) multiple = true
      if (colour < 0) colour = rgb
      if (rgb !== colour) {
        distinct = true
        varied++
        if (!replacing || !opaque) return
      }
    }
    if (distinct && opaque && !overlapsFlatPatch(new Uint8Array(pixels.buffer), 256, 0, 0, 256, 256)) {
      cells[(y - plan.y0) * (plan.x1 - plan.x0) + x - plan.x0] = 1
    }
  }
  function compare(previous) {
    check(multiple, 'Only one visible colour or no map was found. Check the original file.')
    const result = { varied, lost: null }
    if (!previous) return result
    const { packagePath, attestation, maxZoom } = previous
    const { isPackageIdentityCurrent } = require('./official-map-package.cjs')
    if (!isPackageIdentityCurrent(packagePath, attestation)) return result
    const Database = require('better-sqlite3')
    const db = new Database(packagePath, { readonly: true, fileMustExist: true })
    try {
      const addresses = db.prepare('SELECT tile_column, tile_row FROM tiles WHERE zoom_level=?')
      let lost = 0
      const scale = 2 ** (plan.maxZoom - maxZoom)
      for (const row of addresses.iterate(maxZoom)) {
        const x = row.tile_column * scale - plan.x0
        const y = (2 ** maxZoom - 1 - row.tile_row) * scale - plan.y0
        const width = plan.x1 - plan.x0
        let covered = scale >= 1 && x >= 0 && y >= 0 && x + scale <= width && y + scale <= plan.y1 - plan.y0
        for (let j = 0; covered && j < scale; j++) {
          for (let i = 0; i < scale; i++) {
            if (!cells[(y + j) * width + x + i]) { covered = false; break }
          }
        }
        if (!covered) lost++
      }
      if (isPackageIdentityCurrent(packagePath, attestation)) result.lost = lost
    } finally { db.close() }
    return result
  }
  return { record, compare }
}

/** Free space must allow the next batch and the existing tracking reserve. */
function space(file) {
  const { bavail, bsize } = fs.statfsSync(file)
  const free = bavail * bsize
  check(Number.isSafeInteger(free) && free >= 1024 ** 3 + 32 * 1024 ** 2,
    'Free more space on the laptop. Keep at least 1 GiB available for tracking.')
  return free
}

/** Read the complete input for local provenance including any unused embedded overviews. */
function fingerprint(fd, size, report) {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(1024 ** 2)
  report('source', 0, size)
  for (let i = 0; i < size;) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - i), i)
    check(n > 0, CHANGED)
    hash.update(buf.subarray(0, n))
    i += n
    report('source', i, size)
  }
  return hash.digest('hex')
}

/** Build only in the installer's exclusive disposable file, never touch a registered map. */
function prepare(image, plan, file, digest, report, previous) {
  const Database = require('better-sqlite3')
  space(file)
  check(fs.lstatSync(file).isFile() && fs.statSync(file).size === 0, 'Choose the map again to start a new local copy.')
  const db = new Database(file, { fileMustExist: true })
  try {
    // This exclusively created file has no previous content. Keep its tiny rollback
    // journal in memory so only the disposable candidate remains after a power loss.
    check(db.pragma('journal_mode=MEMORY', { simple: true }) === 'memory')
    db.exec(`
      PRAGMA synchronous=FULL;
      PRAGMA cache_size=-16384;
      CREATE TABLE tiles(zoom_level INTEGER, tile_column INTEGER, tile_row INTEGER, tile_data BLOB);
      CREATE UNIQUE INDEX tile_index ON tiles(zoom_level,tile_column,tile_row);
      CREATE TABLE metadata(name TEXT PRIMARY KEY,value TEXT);
      BEGIN;`)
    const insert = db.prepare('INSERT INTO tiles VALUES (?,?,?,?)')
    let sinceCheck = 0
    const detail = detailIndex(plan, Boolean(previous))
    buildPyramid(image, plan, (z, x, y, bytes, pixels) => {
      if (z === plan.maxZoom) detail.record(x, y, pixels)
      if ((sinceCheck += bytes.length + 8192) > 8 * 1024 ** 2) {
        space(file)
        sinceCheck = 0
      }
      insert.run(z, x, 2 ** z - 1 - y, bytes)
    }, completed => report('prepare', completed, plan.total))
    const comparison = detail.compare(previous)
    const meta = db.prepare('INSERT INTO metadata VALUES (?,?)')
    for (const [key, value] of Object.entries({
      name: 'Discovery Topo', format: 'png', bounds: plan.bounds.join(','), minzoom: 8,
      maxzoom: plan.maxZoom, source_sha256: digest, source_crs: 'EPSG:2157', converter: 'sar-discovery-1',
    })) meta.run(key, String(value))
    db.exec('COMMIT')
    return comparison
  } finally { db.close() }
}

/** Preview and preparation each re-open and re-check the selected regular file. */
function convert({ sourcePath, packagePath, identity, directory, previous }) {
  let last = 0
  let stage
  function report(phase, completed, total) {
    const now = performance.now()
    if (phase !== stage || now - last >= 200 || completed === total) {
      stage = phase
      last = now
      parentPort.postMessage({ progress: { phase, completed, total } })
    }
  }
  const fd = fs.openSync(sourcePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const initial = snapshot(sourcePath, fd)
    const image = openRaster(fd, initial.size)
    const plan = extent(image)
    if (!packagePath) {
      return { ...plan, ...initial, ...sampleMap(image, plan), free: space(directory || require('node:os').tmpdir()) }
    }
    check(identity === initial.identity, CHANGED)
    const hash = fingerprint(fd, initial.size, report)
    const comparison = prepare(image, plan, packagePath, hash, report, previous)
    check(snapshot(sourcePath, fd).identity === initial.identity, CHANGED)
    const out = fs.openSync(packagePath, 'r+')
    try { fs.fsyncSync(out) } finally { fs.closeSync(out) }
    return { size: fs.statSync(packagePath).size, ...comparison }
  } finally { fs.closeSync(fd) }
}

if (parentPort && workerData?.job === 'discovery-tiff') {
  try { parentPort.postMessage({ result: convert(workerData) }) }
  catch (error) { parentPort.postMessage({ error: error instanceof DiscoveryError ? error.message : FAILED }) }
}

/** Wait for exit before releasing file ownership, including on cancellation. */
function runGeoTiff(options, signal, progress) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const worker = new Worker(__filename, { workerData: { ...options, job: 'discovery-tiff' } })
    let timer, result, error
    const stop = () => { void worker.terminate() }
    const arm = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        error = 'Discovery: The drive stopped responding. Check the connection and try again.'
        stop()
      }, 120000)
    }
    arm()
    signal?.addEventListener('abort', stop, { once: true })
    worker.on('message', message => {
      arm()
      if (message.progress) progress?.(message.progress)
      else if (message.error) error = message.error
      else result = message.result
    })
    worker.on('error', () => { error = FAILED })
    worker.on('exit', code => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (signal?.aborted) reject(new Error('Discovery: Cancelled. Saved maps unchanged.'))
      else if (code || error || !result) reject(new Error(error || FAILED))
      else resolve(result)
    })
  })
}
module.exports = { runGeoTiff }
