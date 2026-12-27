import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { afterEach, expect, it } from 'vitest'
import { discoveryTiff } from '../fixtures/discovery-tiff'
import { DEFAULT_APP_SETTINGS, createSettingsDraft } from '../../src/features/settings/settings-types'
import { wgs84ToITM } from '../../src/lib/coordinates'

const require = createRequire(import.meta.url)
const { runGeoTiff } = require('../../electron/discovery-tiff-worker.cjs')
const { inspectOfficialMapPackage } = require('../../electron/official-map-package.cjs')
const { PNG } = require('pngjs')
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
