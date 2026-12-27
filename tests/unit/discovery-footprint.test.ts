import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { qualifyOfficialMapView } = require('../../electron/official-map-view-qualification.cjs')
const mapId = 'official_discovery_topo'
const pack = { id: 'one', mapId, status: 'ready', minZoom: 0, maxZoom: 2,
  attestation: { version: 1, sha256: 'a'.repeat(64) } }
const bounds = { west: 5, east: 25, north: -5, south: -20 }
const input = { mapId, zoom: 2, bounds }

it('checks the highest displayable level of a higher resolution pack', async () => {
  const options = { ...fixture(0), packages: [{ ...pack, maxZoom: 20 }] }
  const area = { west: 0.00001, east: 0.0005, north: -0.00001, south: -0.0005 }
  expect(await qualifyOfficialMapView({ ...input, zoom: 18, bounds: area }, options)).toMatchObject({
    status: 'complete', message: expect.stringContaining('z19'),
  })
})

it.each([null, -1, 3, 0.5])('does not trust an invalid minimum zoom %s', async minZoom => {
  const options = { ...fixture(0), packages: [{ ...pack, minZoom }] }
  await expect(qualifyOfficialMapView(input, options)).rejects.toThrow('Validate')
  expect(options.readTile).not.toHaveBeenCalled()
})

/** Synthetic native bitmap with a transparent or uncertain western strip. */
function pixels(edge: number, alpha = 0, width = 256) {
  const bitmap = Buffer.alloc(width * width * 4, 255)
  for (let i = 0; i < width * width; i++) {
    if (i % width < edge) bitmap[i * 4 + 3] = alpha
    else bitmap[i * 4] = i % 2
  }
  return { bitmap, width }
}

/** Exercise the real pixel scan after the injectable native decode boundary. */
function fixture(edge: number, alpha = 0, width = 256) {
  return { packages: [pack], isCurrent: () => true,
    readTile: vi.fn(async () => ({ status: 'hit', bytes: Buffer.of(2) })),
    decodeBitmap: () => pixels(edge, alpha, width) }
}

it.each([256, 512])('clips to the requested area on %i pixel images', async width => {
  expect(await qualifyOfficialMapView(input, fixture(width / 2, 0, width))).toMatchObject({ status: 'missing', usableTiles: 0 })
  expect(await qualifyOfficialMapView(input, fixture(width / 6, 0, width))).toMatchObject({ status: 'partial', usableTiles: 0 })
  expect(await qualifyOfficialMapView(input, fixture(1, 0, width))).toMatchObject({ status: 'complete', usableTiles: 1 })
})

it.each([0, 255])('applies equivalent %i fill thresholds to both supported tile sizes', async value => {
  for (const width of [256, 512]) {
    const threshold = (value === 255 ? 40 : 16) * width / 256
    for (const side of [threshold - 1, threshold]) {
      const options = fixture(0, 255, width)
      const image = pixels(0, 255, width)
      const start = 25 * width / 256
      for (let y = start; y < start + side; y++) {
        for (let x = start; x < start + side; x++) {
          const i = (y * width + x) * 4
          image.bitmap.fill(value, i, i + 3)
        }
      }
      options.decodeBitmap = () => image
      const result = await qualifyOfficialMapView(input, options)
      expect(result.status).toBe(side === threshold ? 'partial' : 'complete')
    }
  }
})

it.each([0, 255])('withholds certainty for a large flat patch of %i inside a varied opaque tile', async value => {
  const options = fixture(0)
  const image = pixels(0)
  for (let y = 28; y < 78; y++) {
    for (let x = 20; x < 70; x++) {
      const start = (y * 256 + x) * 4
      image.bitmap.fill(value, start, start + 3)
    }
  }
  options.decodeBitmap = () => image
  expect(await qualifyOfficialMapView(input, options)).toMatchObject({ status: 'partial', usableTiles: 0 })
})

it('does not certify translucent or solid white areas or call white missing', async () => {
  for (const alpha of [127, 255]) {
    expect(await qualifyOfficialMapView(input, fixture(256, alpha))).toMatchObject({ status: 'partial', usableTiles: 0 })
  }
})

it('checks the finest underlying detail even where an opaque overview masks a gap', async () => {
  const options = fixture(0)
  options.readTile.mockImplementation(async () => ({ status: 'miss', bytes: Buffer.alloc(0) }))
    .mockResolvedValueOnce({ status: 'hit', bytes: Buffer.of(1) })
  expect(await qualifyOfficialMapView({ ...input, zoom: 1 }, options)).toMatchObject({ status: 'partial', usableTiles: 1, message: expect.stringContaining('0/1') })
})

it('keeps the requested zoom and checks the corresponding native pixels when enlarged', async () => {
  const options = fixture(0)
  expect(await qualifyOfficialMapView({ ...input, zoom: 3 }, options)).toMatchObject({ status: 'complete', sourceZoom: 2, zoom: 3 })
  expect(options.readTile).toHaveBeenCalledWith(pack, { mapId, z: 2, x: 2, y: 2 })
})

it('bounds work on a national overview and withholds certification', async () => {
  const options = { ...fixture(0), packages: [{ ...pack, maxZoom: 16 }] }
  expect(await qualifyOfficialMapView(input, options)).toMatchObject({ status: 'partial', usableTiles: 1, message: expect.stringContaining('Too wide') })
  expect(options.readTile).toHaveBeenCalledTimes(1)
})

it('does not count a lower-resolution fallback toward complete detail', async () => {
  const options = fixture(0)
  options.packages.push({ ...pack, id: 'alternate', maxZoom: 1 })
  options.readTile.mockResolvedValueOnce({ status: 'miss', bytes: Buffer.alloc(0) })
  const result = await qualifyOfficialMapView(input, options)
  expect(result).toMatchObject({ status: 'partial', usableTiles: 0, message: expect.stringContaining('lower resolution') })
})

it('rejects a failed pixel inspection without certifying an image', async () => {
  const options = fixture(0)
  options.decodeBitmap = () => ({ bitmap: Buffer.alloc(4), width: 256 })
  await expect(qualifyOfficialMapView(input, options)).rejects.toThrow('Cannot inspect')
})
