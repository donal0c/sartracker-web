import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { readDiscoveryTile, cropDiscoveryTile } = require('../../electron/discovery-zoom.cjs')
const tile = { mapId: 'official_discovery_topo', z: 17, x: 61753, y: 43054 }
const overview = { minZoom: 8, maxZoom: 14 }
const detail = { minZoom: 8, maxZoom: 16 }

it('tries native detail before a competing overview and only enlarges the exact quadrant', async () => {
  const read = vi.fn(async () => ({ status: 'hit', bytes: Buffer.of(1) }))
  const row = await readDiscoveryTile([overview, detail], tile, read)
  expect(read).toHaveBeenCalledExactlyOnceWith(detail, { ...tile, z: 16, x: 30876, y: 21527 })
  const crop = vi.fn().mockReturnValue({ toPNG: () => Buffer.of(9) })
  expect(cropDiscoveryTile(row, tile, { createFromBuffer: () => ({ getSize: () => ({ width: 256, height: 256 }), crop }) })).toEqual(Buffer.of(9))
  expect(crop).toHaveBeenCalledWith({ x: 128, y: 0, width: 128, height: 128 })
})

it('uses a separate overview pack on a local miss, never a coarser tile from the same incomplete pack', async () => {
  const read = vi.fn().mockResolvedValueOnce({ status: 'miss' }).mockResolvedValue({ status: 'hit' })
  expect(await readDiscoveryTile([overview, detail], tile, read)).toMatchObject({ source: { z: 14, x: 7719, y: 5381 } })
  expect(read).toHaveBeenCalledTimes(2)
  expect(await readDiscoveryTile([detail], tile, async () => ({ status: 'miss' }))).toEqual({ status: 'miss' })
})

it('never covers a read failure with lower resolution artwork', async () => {
  const read = vi.fn().mockResolvedValueOnce({ status: 'package_error' }).mockResolvedValue({ status: 'hit' })
  expect(await readDiscoveryTile([overview, detail], tile, read)).toMatchObject({ status: 'package_error' })
  expect(read).toHaveBeenCalledTimes(1)
})
