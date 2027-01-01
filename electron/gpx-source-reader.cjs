const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { matchesGpxPath } = require('./gpx-area-scan.cjs')

const MAX_GPX_SOURCE_BYTES = 8 * 1024 * 1024

/** Reads exact GPX bytes into one fixed ceiling buffer and rejects the first excess byte. */
async function readBoundedGpxSource(sourcePath, areaScan = false) {
  // A directory can be replaced between enumeration, hashing and worker admission.
  if (areaScan && !matchesGpxPath(sourcePath, await fs.realpath(sourcePath))) {
    throw new Error('GPX path changed to a link. Check the area folder and rescan.')
  }
  const handle = await fs.open(sourcePath, areaScan
    ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('GPX source path is not a file.')
    if (areaScan) {
      const actual = await fs.realpath(process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : sourcePath)
      const expected = await fs.lstat(sourcePath)
      if (!matchesGpxPath(sourcePath, actual) || !expected.isFile() || expected.ino !== stat.ino || expected.dev !== stat.dev) {
        throw new Error('GPX path changed or became a link. Check the area folder and rescan.')
      }
    }
    if (stat.size > MAX_GPX_SOURCE_BYTES) throw createSizeError()
    const buffer = Buffer.allocUnsafe(MAX_GPX_SOURCE_BYTES + 1)
    let total = 0
    while (total <= MAX_GPX_SOURCE_BYTES) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        Math.min(64 * 1024, (MAX_GPX_SOURCE_BYTES + 1) - total),
        null,
      )
      if (bytesRead === 0) return buffer.subarray(0, total)
      total += bytesRead
    }
    throw createSizeError()
  } finally {
    await handle.close()
  }
}

/** Returns the stable operator-facing engineering-bound failure. */
function createSizeError() {
  return new Error('GPX source exceeds the 8 MiB evidence import safety limit. Split the source into smaller GPX files and import each file separately.')
}

module.exports = { MAX_GPX_SOURCE_BYTES, readBoundedGpxSource }
