const path = require('node:path')
const { Worker } = require('./mission-worker.cjs')
const { savedPositionGapCount } = require('./gpx-saved-integrity.cjs')
const { compactGpxDisplayGeometry } = require('./gpx-renderer-boundary.cjs')

/** One store-scoped, bounded cache. Only recheck older sources when their identity changes. */
function createSavedGpxMapReader(databasePath) {
  const cache = new Map()
  let bytes = 0
  return async function verifyPage(page) {
    const results = new Map()
    const sources = []
    for (const entry of page.entries) {
      if (savedPositionGapCount(entry.metadata_json) !== null) continue
      const { id, revision_sequence: revision, content_sha256: hash } = entry
      const key = `${id}:${revision}:${hash}`
      if (cache.has(key)) results.set(id, cache.get(key))
      else if (!hash) results.set(id, { unverified: true })
      else sources.push({ id, revision, hash, key })
    }
    if (sources.length) {
      try {
        await checkPage(databasePath, sources, results)
      } catch (error) {
        console.error('GPX source check failed.', error)
        // Keep verified splits, and visibly distinguish the old tracks the worker could not finish.
        for (const { id } of sources) {
          if (!results.has(id)) results.set(id, { unverified: true })
        }
      }
      for (const { id, key } of sources) {
        const result = results.get(id)
        // A budget skip or interrupted read says nothing about the file. Retry on the next map read.
        if (!result?.checked || cache.has(key)) continue
        bytes += result.geometry?.length ?? 0
        cache.set(key, result)
        while (bytes > 8 * 1024 * 1024 || cache.size > 512) {
          const first = cache.keys().next().value
          bytes -= cache.get(first).geometry?.length ?? 0
          cache.delete(first)
        }
      }
    }
    if (results.size === 0) return page
    const undrawn = [...page.undrawn]
    const entries = page.entries.flatMap(entry => {
      const result = results.get(entry.id)
      if (!result) return [entry]
      if (result.unverified) return [{ ...entry, positionUnverified: true }]
      if (result.positionGapCount === 0) return [entry]
      try {
        const geometry = compactGpxDisplayGeometry(result.geometry, Math.max(1024, Buffer.byteLength(entry.geometry_json) + 32))
        return [{ ...entry, geometry_json: geometry, positionGapCount: result.positionGapCount }]
      } catch {
        undrawn.push({ id: entry.id, display_name: entry.display_name, reason: 'GPX gaps leave no continuous line that fits the map.' })
        return []
      }
    })
    return { ...page, entries, undrawn }
  }
}

/** A worker failure leaves a visible failure instead of silently publishing unchecked positions. */
function checkPage(databasePath, sources, results) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'gpx-saved-map-worker.cjs'), { workerData: { databasePath, sources } })
    const timer = setTimeout(() => { void worker.terminate() }, 30_000)
    worker.on('message', item => results.set(item.id, item))
    worker.once('error', error => console.error('GPX source check failed.', error))
    worker.once('exit', code => {
      clearTimeout(timer)
      if (code !== 0 || sources.some(source => !results.has(source.id))) reject(new Error('Could not verify saved GPX tracks. Check the original files.'))
      else resolve()
    })
  })
}

module.exports = { createSavedGpxMapReader }
