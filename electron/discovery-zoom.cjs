/** Prefer the highest available native level. Never fill a hole from the same package's overview. */
async function readDiscoveryTile(packages, tile, readTile, crop) {
  const candidates = packages.map(pack => ({
    pack, z: Number.isInteger(pack.maxZoom) ? Math.min(tile.z, pack.maxZoom) : tile.z,
  })).sort((a, b) => b.z - a.z || (b.pack.maxZoom ?? -1) - (a.pack.maxZoom ?? -1))
  for (const { pack, z } of candidates) {
    if (z < pack.minZoom) continue
    const scale = 2 ** (tile.z - z)
    const source = { ...tile, z, x: Math.floor(tile.x / scale), y: Math.floor(tile.y / scale) }
    const row = await readTile(pack, source)
    if (row.status === 'hit') {
      const hit = { ...row, source, pack }
      if (crop && z < tile.z) {
        const bytes = crop(hit, tile)
        if (bytes === null) continue
        return { ...hit, bytes }
      }
      return hit
    }
    if (row.status !== 'miss') return row
  }
  return { status: 'miss' }
}

/** MapLibre scales the crop to the requested tile. Beyond single pixels repeat that one source pixel. */
function cropDiscoveryTile(row, tile, nativeImage = require('electron').nativeImage) {
  const image = nativeImage.createFromBuffer(Buffer.from(row.bytes))
  const { width, height } = image.getSize()
  if (width !== height || ![256, 512].includes(width)) throw new Error('Cannot enlarge this Discovery map tile.')
  const scale = 2 ** (tile.z - row.source.z)
  const size = Math.max(1, width / scale)
  const offset = axis => Math.floor((axis % scale) * width / scale)
  const cropped = image.crop({ x: offset(tile.x), y: offset(tile.y), width: size, height: size })
  const bitmap = cropped.toBitmap()
  if (bitmap.length !== size * size * 4) throw new Error('Cannot inspect this Discovery crop.')
  for (let i = 3; i < bitmap.length; i += 4) {
    if (bitmap[i] > 0) return cropped.toPNG()
  }
  return null
}

/** MBTiles can hold higher zooms than this application's official raster source supports. */
function finestDiscoveryLevel(packages) {
  return Math.min(19, Math.max(...packages.map(pack => pack.maxZoom)))
}

module.exports = { readDiscoveryTile, cropDiscoveryTile, finestDiscoveryLevel }
