'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')

/** No symlinks, including ancestors. macOS itself aliases these two temporary roots. */
function matchesGpxPath(requested, actual) {
  return actual === requested || (process.platform === 'darwin'
    && (requested.startsWith('/var/') || requested.startsWith('/tmp/')) && actual === '/private' + requested)
}

/**
 * One breadth-first pass, including the root and future children. Keep identical
 * basenames at separate paths. No GPX bytes, parallel stat fan-out or recursion.
 */
async function scanAreaTree(root, preview) {
  const queue = [{ directory: root, depth: 0 }]
  const seen = new Set()
  const paths = []
  const examples = []
  const problems = new Set()
  let scanned = 0
  let pathBytes = 0
  let folders = 0
  const deadline = performance.now() + 15_000
  directories: for (const { directory, depth } of queue) {
    if (performance.now() > deadline) { problems.add('time limit'); break }
    try {
      const current = await fs.lstat(directory, { bigint: true })
      if (!current.isDirectory() || !matchesGpxPath(directory, await fs.realpath(directory))) {
        problems.add('changed folder or link')
        continue
      }
      const key = current.dev + ':' + current.ino
      if (seen.has(key)) { problems.add('repeated folder'); continue }
      seen.add(key)
      if (depth > 0) {
        folders++
        if (examples.length < 5) examples.push(path.relative(root, directory))
      }
      for await (const entry of await fs.opendir(directory)) {
        if (++scanned > 20_000 || performance.now() > deadline) {
          problems.add('entry or time limit')
          break directories
        }
        if (entry.isSymbolicLink()) { problems.add('symbolic link'); continue }
        const source = path.join(directory, entry.name)
        if (Buffer.byteLength(source) > 4096 || source.trim() !== source || entry.name.includes('\uFFFD')) {
          problems.add('unsupported name or path length')
          continue
        }
        if (entry.isDirectory()) {
          if (depth === 8) { problems.add('depth limit'); continue }
          if (queue.length >= 257) { problems.add('folder limit'); continue }
          queue.push({ directory: source, depth: depth + 1 })
        } else if (!entry.isFile()) {
          problems.add('unknown or unreadable entry')
        } else if (path.extname(entry.name).toLowerCase() === '.gpx') {
          pathBytes += Buffer.byteLength(source)
          if (paths.length >= 2000 || pathBytes > 2 * 1024 * 1024) {
            problems.add('file or path size limit')
            break directories
          }
          paths.push(source)
        }
      }
      if (performance.now() > deadline) { problems.add('time limit'); break }
    } catch (error) {
      if (!depth) throw error
      problems.add('unreadable folder')
    }
  }
  const result = preview ? { folders, files: paths.length, examples } : { paths }
  if (problems.size) result.warning = 'GPX scan incomplete (' + [...problems].join(', ')
    + '). Some tracks may be missing. Check the drive and folders, then rescan or import files directly.'
  return result
}

module.exports = { matchesGpxPath, scanAreaTree }
