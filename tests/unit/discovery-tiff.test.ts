import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, expect, it } from 'vitest'
import { discoveryTiff, layoutTiff } from '../fixtures/discovery-tiff'
import { DEFAULT_APP_SETTINGS, createSettingsDraft } from '../../src/features/settings/settings-types'
import { wgs84ToITM } from '../../src/lib/coordinates'

const require = createRequire(import.meta.url)
const { runGeoTiff } = require('../../electron/discovery-tiff-worker.cjs')
const { inspectOfficialMapPackage, readPackageIdentity } = require('../../electron/official-map-package.cjs')
const { PNG } = require('pngjs')
const { openRaster } = require('../../electron/discovery-tiff.cjs')
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs')
const { createElectronFileSystem } = require('../../electron/file-system.cjs')
const Database = require('better-sqlite3')
const folder = () => mkdtempSync(join(tmpdir(), 'discovery-test-'))
let dir: string
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

function source(bytes: Buffer) {
  dir = folder()
  const file = join(dir, 'region.tif')
  writeFileSync(file, bytes)
  return file
}

/** Real file chooser boundary, settings persistence, workers and local SQLite. */
async function setup() {
  const sourcePath = source(discoveryTiff())
  const controls = { mission: false, lowSpace: false }
  const buildStore = () => createElectronSettingsStore({
    userDataPath: dir,
    getActiveMission: async () => controls.mission ? { id: 'test' } : null,
    decodeOfficialMapTile: (bytes: Uint8Array) => PNG.sync.read(Buffer.from(bytes)).width === 256,
    statfs: async () => ({ bavail: controls.lowSpace ? 1 : 10000000, bsize: 4096 }),
  })
  const store = buildStore()
  const service = createElectronFileSystem({
    userDataPath: dir, mapInstaller: store.mapInstaller, getBrowserWindow: () => null,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [sourcePath] }) },
  })
  await service.chooseOfficialMapPackagePath()
  const mapId = 'official_discovery_topo'
  const preview = () => service.importOfficialMapPackage({ sourcePath, mapId, preview: true })
  const stage = (ticket: string, report?: (progress: { phase: string }) => void) =>
    service.importOfficialMapPackage({ sourcePath, mapId, ticket }, report)
  const save = (packagePath: string) => {
    const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
    draft.officialMaps.packages = [{ mapId, sourceType: 'mbtiles', packagePath }]
    return store.saveAppSettings(draft)
  }
  return { sourcePath, store, buildStore, controls, preview, stage, save }
}

it('preserves settings repair guidance during preview', async () => {
  const { preview } = await setup()
  writeFileSync(join(dir, 'settings.json'), '{')
  await expect(preview()).rejects.toThrow('Save settings first')
})

it('keeps the candidate when the previous database cannot supply a reliable comparison', async () => {
  const sourcePath = source(discoveryTiff())
  const { identity } = await runGeoTiff({ sourcePath })
  const old = join(dir, 'previous.mbtiles')
  new Database(old).exec('create table other(a)').close()
  const attestation = { version: 1, schemaVersion: 1, decoderPolicy: 'native-raster-256-or-512-opaque-v1',
    identity: readPackageIdentity(old), sha256: 'a'.repeat(64) }
  for (const maxZoom of [16, 16.5]) {
    const packagePath = join(dir, 'candidate' + maxZoom + '.mbtiles')
    writeFileSync(packagePath, '')
    const result = await runGeoTiff({ sourcePath, identity, packagePath,
      previous: { packagePath: old, attestation, maxZoom } })
    expect(result.lost).toBeNull()
    expect(result.size).toBeGreaterThan(0)
  }
})

it('rejects a predictor applied to raw strips before any pixel can be altered', async () => {
  const image = layoutTiff('strips')
  for (let i = 0; i < image.readUInt16BE(8); i++) {
    if (image.readUInt16BE(10 + 12 * i) === 317) image.writeUInt16BE(2, 18 + 12 * i)
  }
  await expect(runGeoTiff({ sourcePath: source(image) })).rejects.toThrow(/Discovery/)
})

it.each(['alpha', 'white-edge'] as const)('reports mixed %s areas on first preview and preparation', async layout => {
  const { sourcePath, preview, stage } = await setup()
  writeFileSync(sourcePath, layoutTiff(layout))
  const result = await preview()
  expect(result.sampled).toBe(9)
  expect(result.uncertain).toBe(9)
  const prepared = await stage(result.ticket)
  expect(prepared.message).toContain('9 of 9 detail tiles')
  expect(prepared.message).toContain('blank, partial or uncertain')
  expect(prepared.message).not.toContain('colour variation')
})

it('uses no disposable SQLite sidecar that could survive a sudden shutdown', async () => {
  const raw = Buffer.alloc(1024 * 1024 * 3)
  for (let i = 0; i < raw.length; i += 3) raw[i] = i & 255
  const sourcePath = source(discoveryTiff({ 256: [1024], 257: [1024], 322: [1024], 323: [1024] }, raw))
  const packagePath = join(dir, 'candidate.mbtiles')
  const { identity } = await runGeoTiff({ sourcePath })
  writeFileSync(packagePath, '')
  const entries = new Set<string>()
  await runGeoTiff({ sourcePath, packagePath, identity }, undefined, ({ phase }: { phase: string }) => {
    if (phase === 'prepare') for (const name of readdirSync(dir)) entries.add(name)
  })
  expect([...entries].sort()).toEqual(['candidate.mbtiles', 'region.tif'])
})

it('keeps the previous saved map through rejected replacement, mission start, discard and restart', async () => {
  const { sourcePath, store, buildStore, controls, preview, stage, save } = await setup()
  const initial = await preview()
  expect(initial.replacing).toBe(false)
  expect(initial.artwork).toBeTruthy()
  await expect(stage('not-a-ticket')).rejects.toThrow('Preview')
  const phases = new Set<string>()
  const first = await stage((await preview()).ticket, ({ phase }) => phases.add(phase))
  expect([...phases]).toEqual(['source', 'prepare', 'integrity', 'tiles', 'hash'])
  const saved = await save(first.packagePath)
  expect(saved.officialMaps.packages[0].status).toBe('ready')
  expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(sourcePath)
  const before = readFileSync(first.packagePath)
  const second = await preview()
  expect(second.currentBounds).toEqual(initial.bounds)
  writeFileSync(sourcePath, discoveryTiff({ 33922: [0, 0, 0, 630000, 760000, 0] }))
  await expect(stage(second.ticket)).rejects.toThrow('changed')
  controls.mission = true
  await expect(preview()).rejects.toThrow('active mission')
  controls.mission = false
  const ticket = (await preview()).ticket
  controls.lowSpace = true
  await expect(stage(ticket)).rejects.toThrow('Not enough')
  controls.lowSpace = false
  await expect(stage((await preview()).ticket, ({ phase }) => {
    if (phase === 'prepare') store.mapInstaller.interruptGeoTiff()
  })).rejects.toThrow('cancelled')
  expect(readdirSync(join(dir, 'official-map-packages'))).toHaveLength(1)
  const candidate = await stage((await preview()).ticket)
  expect(candidate.message).toMatch(/[1-9]\d* old tiles may lose/)
  controls.mission = true
  await expect(save(candidate.packagePath)).rejects.toThrow('active mission')
  controls.mission = false
  await store.mapInstaller.discard(candidate.packagePath)
  const interrupted = await stage((await preview()).ticket)
  rmSync(sourcePath)
  const restarted = buildStore()
  await restarted.mapInstaller.recover()
  expect(existsSync(interrupted.packagePath)).toBe(false)
  const loaded = await restarted.loadAppSettings()
  expect(loaded.officialMaps.packages[0].packagePath).toBe(first.packagePath)
  expect(readFileSync(first.packagePath)).toEqual(before)
}, 15000)

it('matches production coordinate controls and nearest source colour on a rotated Mercator mesh', async () => {
  const [e, n] = wgs84ToITM(51.99917, -9.74406)
  const sourcePath = source(discoveryTiff({ 33922: [0, 0, 0, e - 256, n + 256, 0] }))
  const packagePath = join(dir, 'candidate.mbtiles')
  const { identity } = await runGeoTiff({ sourcePath })
  writeFileSync(packagePath, '')
  await runGeoTiff({ sourcePath, packagePath, identity })
  const db = new Database(packagePath, { readonly: true })
  try {
    const rows = db.prepare('select * from tiles where zoom_level=16').all()
    let checked = 0
    for (const { tile_row, tile_column, tile_data } of rows) {
      const { data } = PNG.sync.read(tile_data)
      for (let j = 0; j < 256; j += 13) for (let i = 0; i < 256; i += 17) {
        const x = (tile_column + (i + 0.5) / 256) / 65536
        const y = (65535 - tile_row + (j + 0.5) / 256) / 65536
        const [px, py] = wgs84ToITM(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI, x * 360 - 180)
        const u = (px - e + 256) / 2, v = (n + 256 - py) / 2
        const pos = (j * 256 + i) * 4
        const inside = u >= 0 && v >= 0 && u < 256 && v < 256
        expect(data[pos + 3]).toBe(inside ? 255 : 0)
        if (inside) {
          expect(Math.abs(data[pos] + 0.5 - u)).toBeLessThan(0.501)
          expect(Math.abs(data[pos + 1] + 0.5 - v)).toBeLessThan(0.501)
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(400)
  } finally { db.close() }
})

it('rejects wide strips before decoding rows repeatedly from removable media', async () => {
  const sourcePath = source(discoveryTiff({
    256: [120000], 257: [1], 322: [], 323: [], 324: [], 325: [],
    273: [4096], 278: [1], 279: [1],
  }))
  await expect(runGeoTiff({ sourcePath })).rejects.toThrow('tiled GeoTIFF')
})

it.each(['tiles', 'strips', 'palette', 'alpha'] as const)('places %s by ITM across padded blocks and short edges', async layout => {
  const sourcePath = source(layoutTiff(layout))
  const { identity } = await runGeoTiff({ sourcePath })
  const packagePath = join(dir, 'candidate.mbtiles')
  writeFileSync(packagePath, '')
  await runGeoTiff({ sourcePath, packagePath, identity })
  const db = new Database(packagePath, { readonly: true })
  try {
    const rows = db.prepare('select * from tiles where zoom_level=16').all()
    let right = 0, bottom = 0, checked = 0
    for (const { tile_row, tile_column, tile_data } of rows) {
      const { data } = PNG.sync.read(tile_data)
      for (let j = 0; j < 256; j += 3) for (let i = 0; i < 256; i += 5) {
        const x = (tile_column + (i + 0.5) / 256) / 65536
        const y = (65535 - tile_row + (j + 0.5) / 256) / 65536
        const [px, py] = wgs84ToITM(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI, x * 360 - 180)
        const sx = (px - 599744) / 2, sy = (750256 - py) / 2
        if (Math.abs(sx - Math.round(sx)) < 0.001 || Math.abs(sy - Math.round(sy)) < 0.001) continue
        const u = Math.floor(sx), v = Math.floor(sy)
        const pos = (j * 256 + i) * 4
        const inside = u >= 0 && v >= 0 && u < 300 && v < 300
        if (inside && u >= 160) right++
        if (inside && v >= 294) bottom++
        const visible = inside && !(layout === 'alpha' && u >= 150)
        if (data[pos + 3] !== (visible ? 255 : 0)) throw new Error('Unexpected alpha at ' + [u, v].join(','))
        if (visible) {
          const value = u % 256
          if (data[pos] !== value || data[pos + 1] !== (layout === 'palette' ? value : v % 256) ||
            data[pos + 2] !== (layout === 'palette' ? value : 9)) throw new Error('Wrong colour at ' + [u, v].join(','))
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(3000)
    expect(right).toBeGreaterThan(0)
    expect(bottom).toBeGreaterThan(0)
  } finally { db.close() }
})

it.each(['white-edge', 'alpha'] as const)('does not count the mixed %s replacement as complete', async layout => {
  const { preview, stage, sourcePath, save } = await setup()
  writeFileSync(sourcePath, layoutTiff('tiles'))
  const first = await stage((await preview()).ticket)
  await save(first.packagePath)
  writeFileSync(sourcePath, layoutTiff(layout))
  const next = await stage((await preview()).ticket)
  const db = new Database(first.packagePath, { readonly: true })
  try {
    const { n } = db.prepare('select count(*) as n from tiles where zoom_level=16').get()
    expect(next.message).toContain(n + ' old tiles may lose')
  } finally { db.close() }
})

it('rejects repeated strip addresses even with plausible sizes and room in the file', async () => {
  const raw = Buffer.alloc(256 * 256 * 3)
  const bytes = discoveryTiff({ 259: [1], 322: [], 323: [], 324: [], 325: [],
    273: [4096, 4096], 278: [128], 279: [raw.length / 2, raw.length / 2] })
  const file = Buffer.concat([bytes.subarray(0, 4096), raw])
  await expect(runGeoTiff({ sourcePath: source(file) })).rejects.toThrow('Discovery')
})

it('checks horizontal predictor reset on every row and preserves all RGB samples', () => {
  const raw = Buffer.alloc(256 * 256 * 3)
  for (let i = 0; i < raw.length; i += 3) {
    raw[i] = i % 768 === 0 ? 240 : 1
    raw[i + 1] = i % 768 === 0 ? 5 : 255
    raw[i + 2] = i % 768 === 0 ? 21 : 0
  }
  const file = source(discoveryTiff({ 317: [2] }, raw))
  const fd = openSync(file, 'r')
  try {
    const pixels = openRaster(fd, statSync(file).size).block(0)
    expect(pixels[256]).toBe(0xff1505f0)
    expect(pixels[272]).toBe(0xff15f500)
  } finally { closeSync(fd) }
})

it('preserves partial alpha and resolves palette entries without removing pure black or white', () => {
  const palette = Array.from({ length: 768 }, (_, i) => (i % 256) * 257)
  const indices = Buffer.alloc(65536)
  indices[1] = 255
  const indexed = source(discoveryTiff({ 258: [8], 262: [3], 277: [1], 320: palette }, indices))
  const fd = openSync(indexed, 'r')
  try {
    const pixels = openRaster(fd, statSync(indexed).size).block(0)
    expect(pixels[0]).toBe(0xff000000)
    expect(pixels[1]).toBe(0xffffffff)
  } finally { closeSync(fd) }
  const rgba = Buffer.alloc(65536 * 4)
  rgba.writeUInt32LE(0x7f445566, 0)
  writeFileSync(indexed, discoveryTiff({ 258: [8, 8, 8, 8], 277: [4], 338: [2] }, rgba))
  const next = openSync(indexed, 'r')
  try {
    expect(openRaster(next, statSync(indexed).size).block(0)[0]).toBe(0x7f445566)
  } finally { closeSync(next) }
})

it('refuses to open an existing package as a disposable destination', async () => {
  const sourcePath = source(discoveryTiff())
  const { identity } = await runGeoTiff({ sourcePath })
  const packagePath = join(dir, 'registered.mbtiles')
  writeFileSync(packagePath, 'must survive')
  await expect(runGeoTiff({ sourcePath, identity, packagePath })).rejects.toThrow('new local copy')
  expect(readFileSync(packagePath, 'utf8')).toBe('must survive')
})

it.each([
  [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 2, 3072, 0, 1, 2157],
  [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 29902],
  [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 2157, 3076, 0, 1, 9002],
  [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 2157, 3072, 0, 1, 29902],
  [1, 1, 0, 4, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, 2157, 1026, 34737, 100, 0],
].map(keys => ({ keys })))('refuses contradictory or unsupported GeoKeys $keys', async ({ keys }) => {
  const sourcePath = source(discoveryTiff({ 34735: keys }))
  await expect(runGeoTiff({ sourcePath })).rejects.toThrow('position')
})

it('refuses a positioning companion, truncated file, inflated excess and malformed block tables', async () => {
  const sourcePath = source(discoveryTiff())
  writeFileSync(join(dir, 'region.TFW'), 'invalid')
  await expect(runGeoTiff({ sourcePath })).rejects.toThrow('Supporting files')
  rmSync(join(dir, 'region.TFW'))
  const huge = discoveryTiff()
  huge.writeUInt32LE(0xffffffff, 14)
  const loop = discoveryTiff()
  loop.writeUInt32LE(8, 10 + loop.readUInt16LE(8) * 12)
  for (const bytes of [huge, loop, discoveryTiff().subarray(0, -1), discoveryTiff({}, Buffer.alloc(256 * 256 * 3 + 1))]) {
    writeFileSync(sourcePath, bytes)
    await expect(runGeoTiff({ sourcePath })).rejects.toThrow(/Discovery/)
  }
})

it.each([0, 255, 83])('refuses a constant visible colour %i even at a partially transparent boundary', async value => {
  const sourcePath = source(discoveryTiff({}, Buffer.alloc(256 * 256 * 3, value)))
  const packagePath = join(dir, 'candidate.mbtiles')
  const preview = await runGeoTiff({ sourcePath })
  writeFileSync(packagePath, '')
  await expect(runGeoTiff({ sourcePath, packagePath, identity: preview.identity })).rejects.toThrow(/colour/)
})

it('previews and prepares a regional purchase around the ITM origin for normal verification', async () => {
  const sourcePath = source(discoveryTiff())
  const packagePath = join(dir, 'candidate.mbtiles')
  const preview = await runGeoTiff({ sourcePath })
  expect(preview.maxZoom).toBe(16)
  expect(preview.bounds[0]).toBeLessThan(-8)
  expect(preview.bounds[3]).toBeGreaterThan(53.5)
  writeFileSync(packagePath, '')
  await runGeoTiff({ sourcePath, packagePath, identity: preview.identity })
  const verified = await inspectOfficialMapPackage(packagePath, {
    decodeTile: (bytes: Buffer) => PNG.sync.read(bytes).width === 256,
  })
  expect(verified.maxZoom).toBe(16)
  expect(verified.bounds).toEqual(preview.bounds)
})

it.each([{ 274: [6] }, { 34264: [1] }, { 34735: [] }, { 317: [3] }, { 324: [99999999] },
  { 33550: [2, -2, 0] }, { 33922: [0, 0, 0, NaN, 0, 0] }])('refuses unsafe placement or decoding %j', async changes => {
  await expect(runGeoTiff({ sourcePath: source(discoveryTiff(changes)) })).rejects.toThrow(/Discovery/)
})
