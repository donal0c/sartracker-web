import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { deflateSync } from 'node:zlib'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildFieldReadinessChecklist } from '../../src/features/map/field-readiness-checklist'
import type { OfficialMapViewQualification } from '../../src/features/map/official-map-view-qualification'
import { stripedBitmap } from '../fixtures/discovery-bitmap'
import {
  createSettingsDraft,
  DEFAULT_APP_SETTINGS,
  type AppSettings,
} from '../../src/features/settings/settings-types'

const require = createRequire(import.meta.url)

type SqliteStatement = {
  readonly run: (...params: readonly unknown[]) => unknown
}

type SqliteDatabase = {
  readonly close: () => void
  readonly exec: (sql: string) => void
  readonly prepare: (sql: string) => SqliteStatement
}

type SettingsStore = {
  readonly mapInstaller: {
    readonly recover: () => Promise<void>
    readonly cancel: () => Promise<void>
    readonly discard: (packagePath: string) => Promise<void>
    readonly abandon: () => Promise<void>
  }
  readonly loadAppSettings: () => Promise<AppSettings>
  readonly saveAppSettings: (input: ReturnType<typeof createPackageDraft>) => Promise<AppSettings>
}

type MapProxy = {
  readonly checkOfficialMapView: (input: {
    readonly mapId: 'official_discovery_topo'
    readonly bounds: Bounds
    readonly zoom: number
  }) => Promise<OfficialMapViewQualification>
  readonly close: () => void
  readonly fetchOfficialMapTile: (url: string) => Promise<{
    readonly bytesBase64: string
    readonly contentType: string
  }>
  readonly invalidateSettings: () => void
  readonly withPackageMutation: <T>(operation: () => Promise<T>) => Promise<T>
}

type Bounds = {
  readonly west: number
  readonly south: number
  readonly east: number
  readonly north: number
}

const Database = require('better-sqlite3') as new (filename: string) => SqliteDatabase
const { decodeOfficialMapTile } = require('../../electron/official-map-tile-decoder.cjs') as {
  readonly decodeOfficialMapTile: (
    bytes: Uint8Array,
    format: string,
    nativeImage: NativeImageApi,
  ) => boolean
}
const { createElectronSettingsStore } = require('../../electron/settings-store.cjs') as {
  readonly createElectronSettingsStore: (options: {
    readonly decodeOfficialMapTile: (bytes: Uint8Array, format: string) => boolean
    readonly now: () => Date
    readonly safeStorage: ReturnType<typeof createSafeStorage>
    readonly userDataPath: string
  }) => SettingsStore
}
const { createElectronFileSystem } = require('../../electron/file-system.cjs') as {
  readonly createElectronFileSystem: (options: {
    readonly mapInstaller: SettingsStore['mapInstaller']
    readonly dialog: {
      readonly showOpenDialog: () => Promise<{
        readonly canceled: boolean
        readonly filePaths: readonly string[]
      }>
    }
    readonly getBrowserWindow: () => null
    readonly shell: { readonly openPath: () => Promise<string> }
    readonly statfs: () => Promise<{ readonly bavail: number; readonly bsize: number }>
    readonly userDataPath: string
  }) => {
    readonly chooseOfficialMapPackagePath: () => Promise<string | null>
    readonly importOfficialMapPackage: (input: {
      readonly mapId: string
      readonly sourcePath: string
    }, progress?: (event: {phase: string, completed: number}) => void) => Promise<{ readonly packagePath: string; readonly replacedExisting: boolean }>
  }
}
const { createElectronOfficialMapProxy } = require('../../electron/official-map-proxy.cjs') as {
  readonly createElectronOfficialMapProxy: (options: {
    readonly userDataPath?: string
    readonly powerMonitor?: EventEmitter
    readonly decodeBitmap: typeof stripedBitmap
    readonly decodeOfficialMapTile: (bytes: Uint8Array, format: string) => boolean | Promise<boolean>
    readonly fetch: typeof fetch
    readonly loadSettings: () => Promise<AppSettings>
  }) => MapProxy
}

const TARGET_TILE = { z: 12, x: 1935, y: 1352 } as const
const TARGET_BOUNDS = xyzTileBounds(TARGET_TILE.z, TARGET_TILE.x, TARGET_TILE.y)
const PACKAGE_BOUNDS: Bounds = { west: -10.25, south: 51.85, east: -9.45, north: 52.35 }
const TILE_URL =
  `sartracker-official-map://tile/official_discovery_topo/${TARGET_TILE.z}/${TARGET_TILE.x}/${TARGET_TILE.y}.png`
const PNG_A = createOpaquePng([0xff, 0x00, 0x00, 0xff])
const PNG_B = createOpaquePng([0x00, 0x00, 0xff, 0xff])

let temporaryDirectory: string | null = null

describe('official map freshness and required-view qualification', () => {
  afterEach(async () => {
    vi.restoreAllMocks()
    if (temporaryDirectory !== null) {
      await rm(temporaryDirectory, { force: true, recursive: true })
      temporaryDirectory = null
    }
  })

  it('withdraws legacy readiness even with a matching file identity and digest [DON-532]', async () => {
    const { store, packagePath } = await createFixture(PNG_A)
    await store.saveAppSettings(createPackageDraft(packagePath))
    const db = new Database(packagePath)
    try { db.exec("INSERT INTO metadata VALUES ('crs', 'EPSG:3395')") } finally { db.close() }
    // Simulate the former validator, which recorded the exact wrong-grid file as trusted.
    const settingsPath = path.join(temporaryDirectory!, 'settings.json')
    const saved = JSON.parse(await readFile(settingsPath, 'utf8')) as AppSettings
    const stat = fs.statSync(packagePath, { bigint: true })
    Object.assign(saved.officialMaps.packages[0]!.attestation!, {
      identity: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'),
      sha256: createHash('sha256').update(await readFile(packagePath)).digest('hex'),
    })
    await writeFile(settingsPath, JSON.stringify(saved))
    const reopened = createStore(temporaryDirectory!)
    await reopened.mapInstaller.recover()
    expect((await reopened.loadAppSettings()).officialMaps.packages[0]).toMatchObject({
      status: 'invalid', message: expect.stringContaining('Web Mercator'),
    })
    const proxy = createProxy(async () => saved)
    try {
      await expect(proxy.fetchOfficialMapTile(TILE_URL)).rejects.toThrow('Official map package is unreadable.')
      await expect(proxy.checkOfficialMapView({
        mapId: 'official_discovery_topo', bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z,
      })).rejects.toThrow('no longer matches its validation')
    } finally { proxy.close() }
    const resaved = await reopened.saveAppSettings(createPackageDraft(packagePath))
    expect(resaved.officialMaps.packages[0]).toMatchObject({
      status: 'invalid', message: expect.stringContaining('Web Mercator'),
    })
  })

  it('withdraws readiness after a registered package disappears', async () => {
    const { store, packagePath } = await createFixture(PNG_A)
    const saved = await store.saveAppSettings(createPackageDraft(packagePath))
    expect(saved.officialMaps.packages[0]).toMatchObject({
      status: 'ready',
      tileCount: 1,
      attestation: {
        version: 1,
        schemaVersion: 1,
        decoderPolicy: 'native-raster-256-or-512-opaque-v1',
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    })

    await rm(packagePath)
    const reloaded = await createStore(temporaryDirectory!).loadAppSettings()
    const checklist = buildFieldReadinessChecklist({
      activeMapId: 'official_discovery_topo',
      officialMaps: reloaded.officialMaps,
      viewBounds: TARGET_BOUNDS,
      viewZoom: TARGET_TILE.z,
    })

    expect(reloaded.officialMaps.packages[0]).toMatchObject({
      status: 'invalid',
      message: 'Offline package is missing, changed or unverified. Save Settings to validate it again.',
    })
    expect(checklist.verdict).toBe('not_ready')
    expect(checklist.summaryLabel).toBe('Not field ready')
  })

  it('rejects an undecodable tile package during explicit Save validation', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'sartracker-map-invalid-'))
    temporaryDirectory = rootPath
    const packagePath = path.join(rootPath, 'invalid-tile.mbtiles')
    createMbtilesPackage(packagePath, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: Buffer.from('not-a-png') }])

    const store = createStore(rootPath)
    const saved = await store.saveAppSettings(createPackageDraft(packagePath))

    expect(saved.officialMaps.packages[0]).toMatchObject({
      status: 'invalid',
      bounds: null,
      tileCount: 0,
      message: 'Official map package tile decoder rejected a tile.',
    })
    expect(buildFieldReadinessChecklist({
      activeMapId: 'official_discovery_topo',
      officialMaps: saved.officialMaps,
      viewBounds: TARGET_BOUNDS,
      viewZoom: TARGET_TILE.z,
    }).verdict).toBe('not_ready')
  })

  it('reports missing required-view tiles and keeps the checklist not ready', async () => {
    const { store, packagePath } = await createFixture(PNG_A, {
      x: TARGET_TILE.x - 1,
      y: TARGET_TILE.y,
    })
    const saved = await store.saveAppSettings(createPackageDraft(packagePath))
    const proxy = createProxy(() => store.loadAppSettings())

    try {
      const qualification = await proxy.checkOfficialMapView({
        mapId: 'official_discovery_topo',
        bounds: TARGET_BOUNDS,
        zoom: TARGET_TILE.z,
      })
      expect(qualification).toEqual({
        status: 'missing',
        totalTiles: 1,
        usableTiles: 0,
        mapId: 'official_discovery_topo',
        bounds: TARGET_BOUNDS,
        zoom: TARGET_TILE.z,
        checkedAt: expect.any(String),
        packageIdentities: [{
          id: saved.officialMaps.packages[0]?.id,
          sha256: saved.officialMaps.packages[0]?.attestation?.sha256,
        }],
        message: 'Required local tiles are missing or unusable. Keep an alternative map available.',
      })
      const checklist = buildFieldReadinessChecklist({
        activeMapId: 'official_discovery_topo',
        officialMaps: saved.officialMaps,
        viewBounds: TARGET_BOUNDS,
        viewZoom: TARGET_TILE.z,
        qualification,
      })
      expect(checklist.verdict).toBe('not_ready')
    } finally {
      proxy.close()
    }
  })

  it('keeps the previous reader through failed, cancelled and interrupted updates and switches only on Save', async () => {
    const rootPath = await mkdtemp(path.join(tmpdir(), 'sartracker-map-replace-'))
    temporaryDirectory = rootPath
    const userDataPath = path.join(rootPath, 'user-data')
    const packagePath = path.join(
      userDataPath,
      'official-map-packages',
      'official_discovery_topo.mbtiles',
    )
    const replacementPath = path.join(rootPath, 'replacement.mbtiles')
    await mkdir(path.dirname(packagePath), { recursive: true })
    createMbtilesPackage(packagePath, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: PNG_A }])
    createMbtilesPackage(replacementPath, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: PNG_B }])

    const store = createStore(userDataPath)
    const initial = createPackageDraft(packagePath)
    initial.dataSource.secretInput = 'synthetic-original'
    await store.saveAppSettings(initial)
    const credentialsPath = path.join(userDataPath, 'credentials.json')
    const credentials = await readFile(credentialsPath)
    const originalSettings = await readFile(path.join(userDataPath, 'settings.json'))
    const proxy = createProxy(() => store.loadAppSettings())
    let chosenPath = replacementPath
    const fileSystem = createElectronFileSystem({
      mapInstaller: store.mapInstaller,
      dialog: {
        showOpenDialog: async () => ({ canceled: false, filePaths: [chosenPath] }),
      },
      getBrowserWindow: () => null,
      shell: { openPath: async () => '' },
      statfs: async () => ({ bavail: 1_000_000_000, bsize: 4_096 }),
      userDataPath,
    })

    try {
      const before = await proxy.fetchOfficialMapTile(TILE_URL)
      expect(Buffer.from(before.bytesBase64, 'base64').equals(PNG_A)).toBe(true)

      await fileSystem.chooseOfficialMapPackagePath()
      const request = {
        mapId: 'official_discovery_topo',
        sourcePath: replacementPath,
      }
      const expectPrevious = async () => {
        expect((await createStore(userDataPath).loadAppSettings()).officialMaps.packages[0])
          .toMatchObject({ packagePath, status: 'ready' })
        expect(Buffer.from((await proxy.fetchOfficialMapTile(TILE_URL)).bytesBase64, 'base64')).toEqual(PNG_A)
      }
      const malformed = path.join(userDataPath, 'malformed.mbtiles')
      await writeFile(malformed, 'invalid')
      await expect(fileSystem.importOfficialMapPackage({ ...request, sourcePath: malformed })).rejects.toThrow()
      const wrongGrid = path.join(rootPath, 'world-mercator.mbtiles')
      createMbtilesPackage(wrongGrid, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: PNG_B }])
      const db = new Database(wrongGrid)
      try { db.exec("INSERT INTO metadata VALUES ('crs', 'EPSG:3395')") } finally { db.close() }
      chosenPath = wrongGrid
      await fileSystem.chooseOfficialMapPackagePath()
      await expect(fileSystem.importOfficialMapPackage({ ...request, sourcePath: wrongGrid }))
        .rejects.toThrow(/Web Mercator/)
      await expectPrevious()
      expect(await readdir(path.dirname(packagePath))).toEqual([path.basename(packagePath)])
      chosenPath = replacementPath
      await fileSystem.chooseOfficialMapPackagePath()
      for (const phase of ['copy', 'integrity', 'tiles', 'hash']) {
        await expect(fileSystem.importOfficialMapPackage(request, (progress) => {
          if (progress.phase === phase && (phase === 'integrity' || progress.completed > 0)) void store.mapInstaller.cancel()
        })).rejects.toThrow(/cancelled/iu)
        await expectPrevious()
        expect(await readdir(path.dirname(packagePath))).toEqual([path.basename(packagePath)])
      }
      const interrupted = await fileSystem.importOfficialMapPackage(request)
      for (const change of [{ secretInput: 'synthetic-edit' }, { clearSecret: true }]) {
        const combined = createPackageDraft(interrupted.packagePath)
        Object.assign(combined.dataSource, change)
        await expect(store.saveAppSettings(combined)).rejects.toThrow(/separately/iu)
        expect(await readFile(credentialsPath)).toEqual(credentials)
        expect(await readFile(path.join(userDataPath, 'settings.json'))).toEqual(originalSettings)
        await expectPrevious()
      }
      await store.mapInstaller.cancel()
      await store.mapInstaller.discard('not-the-current-candidate')
      await expect(access(interrupted.packagePath)).resolves.toBeUndefined()
      await createStore(userDataPath).mapInstaller.recover()
      await expect(access(interrupted.packagePath)).rejects.toThrow()
      await expectPrevious()
      const onReload = await fileSystem.importOfficialMapPackage(request)
      await store.mapInstaller.abandon()
      await expect(access(onReload.packagePath)).rejects.toThrow()
      await expectPrevious()
      const abandoned = await fileSystem.importOfficialMapPackage(request)
      const fs = require('node:fs/promises') as typeof import('node:fs/promises')
      const rename = fs.rename
      const saveFailure = vi.spyOn(fs, 'rename').mockImplementation(async (source, destination) => {
        if (destination === path.join(userDataPath, 'settings.json')) throw new Error('interrupted settings rename')
        return rename(source, destination)
      })
      try {
        await expect(store.saveAppSettings(createPackageDraft(abandoned.packagePath)))
          .rejects.toThrow('interrupted settings rename')
      } finally {
        saveFailure.mockRestore()
      }
      await store.mapInstaller.discard(abandoned.packagePath)
      await expect(access(abandoned.packagePath)).rejects.toThrow()
      await expectPrevious()
      const changed = await fileSystem.importOfficialMapPackage(request)
      await writeFile(changed.packagePath, 'changed')
      await expect(store.saveAppSettings(createPackageDraft(changed.packagePath))).rejects.toThrow(/changed/iu)
      await expectPrevious()
      const phases = new Set<string>()
      const replacement = await fileSystem.importOfficialMapPackage(request, ({ phase }) => phases.add(phase))
      expect([...phases]).toEqual(['copy', 'integrity', 'tiles', 'hash'])
      await expectPrevious()
      const updates = createPackageDraft(replacement.packagePath)
      updates.officialMaps.packages = [
        ...createPackageDraft(packagePath).officialMaps.packages,
        ...updates.officialMaps.packages,
      ]
      const interruptedCleanup = vi.spyOn(fs, 'rm').mockRejectedValueOnce(new Error('interrupted'))
      try {
        const published = await store.saveAppSettings(updates)
        expect(published).toMatchObject({
          mapNotice: expect.stringContaining('Settings saved'),
          officialMaps: { packages: [{ packagePath: replacement.packagePath, status: 'ready' }] },
        })
      } finally {
        interruptedCleanup.mockRestore()
      }
      await expect(access(packagePath)).resolves.toBeUndefined()
      const restarted = createStore(userDataPath)
      await restarted.mapInstaller.recover()
      expect((await restarted.loadAppSettings()).officialMaps.packages[0])
        .toMatchObject({ packagePath: replacement.packagePath, status: 'ready' })
      expect(await readdir(path.dirname(packagePath))).toEqual([path.basename(replacement.packagePath)])
      proxy.invalidateSettings()
      const afterSave = await proxy.fetchOfficialMapTile(TILE_URL)
      expect(Buffer.from(afterSave.bytesBase64, 'base64').equals(PNG_B)).toBe(true)
      expect(Buffer.from(afterSave.bytesBase64, 'base64').equals(PNG_A)).toBe(false)
      // Another normal replacement must retire only the managed slot, leaving
      // a separately registered package of the same kind untouched.
      const other = path.join(userDataPath, 'separate.mbtiles')
      createMbtilesPackage(other, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: PNG_A }])
      const last = await fileSystem.importOfficialMapPackage(request)
      const draft = createPackageDraft(last.packagePath)
      draft.officialMaps.packages = [
        ...createPackageDraft(replacement.packagePath).officialMaps.packages,
        ...createPackageDraft(other).officialMaps.packages,
        ...draft.officialMaps.packages,
      ]
      const saved = await store.saveAppSettings(draft)
      expect(saved.dataSource.secretPresent).toBe(true)
      expect(await readFile(credentialsPath)).toEqual(credentials)
      expect(saved.officialMaps.packages.map((entry) => entry.packagePath)).toEqual([last.packagePath, other])
      expect(await readdir(path.dirname(packagePath))).toEqual([path.basename(last.packagePath)])
      await expect(access(other)).resolves.toBeUndefined()
    } finally {
      proxy.close()
    }
  })

  it('reuses one managed Linux hash, never a coverage result, with fixed expiry and invalidation', async () => {
    const { store, packagePath } = await managedFixture()
    const settings = await store.saveAppSettings(createPackageDraft(packagePath))
    const proxy = createProxy(async () => settings)
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    const reads = vi.spyOn(fs, 'createReadStream')
    let now = Date.now() + 2000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      await expect(proxy.checkOfficialMapView(view)).resolves.toMatchObject({status: 'complete'})
      now += 299_999
      await expect(proxy.checkOfficialMapView({...view, bounds: xyzTileBounds(view.zoom, TARGET_TILE.x + 1, TARGET_TILE.y)}))
        .resolves.toMatchObject({status: 'missing'})
      expect(reads).toHaveBeenCalledTimes(1)
      now++
      await proxy.checkOfficialMapView(view)
      expect(reads).toHaveBeenCalledTimes(2)
      now -= 500
      await proxy.checkOfficialMapView(view)
      expect(reads).toHaveBeenCalledTimes(3)
      proxy.invalidateSettings()
      await proxy.checkOfficialMapView(view)
      expect(reads).toHaveBeenCalledTimes(4)
      const restarted = createProxy(async () => settings)
      try { await restarted.checkOfficialMapView(view) } finally { restarted.close() }
      expect(reads).toHaveBeenCalledTimes(5)
    } finally { proxy.close() }
  })

  it.each(['delete', 'replace', 'overwrite', 'sidecar', 'digest', 'policy'] as const)(
    'rejects a warm proof after %s even with stale ready settings', async change => {
      const { store, packagePath } = await managedFixture()
      let settings = await store.saveAppSettings(createPackageDraft(packagePath))
      const proxy = createProxy(async () => settings)
      const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
      try {
        await expect(proxy.checkOfficialMapView(view)).resolves.toMatchObject({status: 'complete'})
        if (change === 'delete') await rm(packagePath)
        if (change === 'replace') {
          await fs.promises.rename(packagePath, packagePath + '.old')
          createMbtilesPackage(packagePath, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: PNG_B }])
        }
        if (change === 'overwrite') {
          const bytes = await readFile(packagePath)
          const stat = await fs.promises.stat(packagePath)
          bytes[bytes.length - 1] = 123
          await writeFile(packagePath, bytes)
          await fs.promises.utimes(packagePath, stat.atime, stat.mtime)
        }
        if (change === 'sidecar') await writeFile(packagePath + '-wal', 'sidecar')
        if (change === 'digest' || change === 'policy') {
          settings = structuredClone(settings)
          Object.assign(settings.officialMaps.packages[0]!.attestation!,
            change === 'digest' ? {sha256: '0'.repeat(64)} : {decoderPolicy: 'unknown'})
        }
        await expect(proxy.checkOfficialMapView(view)).rejects.toThrow('validate it again')
      } finally { proxy.close() }
    })

  it('drops proof on suspend and resume, and rehashes on unsupported storage and platforms', async () => {
    const { store, packagePath } = await managedFixture()
    const settings = await store.saveAppSettings(createPackageDraft(packagePath))
    const powerMonitor = new EventEmitter()
    const proxy = createProxy(async () => settings, {powerMonitor})
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    const reads = vi.spyOn(fs, 'createReadStream')
    try {
      await proxy.checkOfficialMapView(view)
      powerMonitor.emit('suspend')
      await proxy.checkOfficialMapView(view)
      powerMonitor.emit('resume')
      await proxy.checkOfficialMapView(view)
      expect(reads).toHaveBeenCalledTimes(3)
      vi.mocked(os.platform).mockReturnValue('win32')
      await proxy.checkOfficialMapView(view)
      await proxy.checkOfficialMapView(view)
      vi.mocked(os.platform).mockReturnValue('linux')
      vi.mocked(fs.statfsSync).mockReturnValue({...fs.statfsSync(packagePath), type: 0x6969})
      await proxy.checkOfficialMapView(view)
      await proxy.checkOfficialMapView(view)
      expect(reads).toHaveBeenCalledTimes(7)
    } finally { proxy.close() }
    expect(powerMonitor.eventNames()).toEqual([])
  })

  it('rehashes independently registered files even on local Linux storage', async () => {
    const { store, packagePath } = await managedFixture()
    const external = path.join(temporaryDirectory!, 'outside.mbtiles')
    await fs.promises.rename(packagePath, external)
    const settings = await store.saveAppSettings(createPackageDraft(external))
    const proxy = createProxy(async () => settings)
    const reads = vi.spyOn(fs, 'createReadStream')
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    try {
      await proxy.checkOfficialMapView(view)
      await proxy.checkOfficialMapView(view)
      expect(reads).toHaveBeenCalledTimes(2)
    } finally { proxy.close() }
  })

  it('rejects a proof that expires while decoding and rehashes on retry', async () => {
    const { store, packagePath } = await managedFixture()
    const settings = await store.saveAppSettings(createPackageDraft(packagePath))
    const reads = vi.spyOn(fs, 'createReadStream')
    const proxy = createProxy(async () => settings, {decodeOfficialMapTile: () => {
      vi.mocked(Date.now).mockReturnValue(Date.now() + 300_000)
      return true
    }})
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    try {
      await expect(proxy.checkOfficialMapView(view)).rejects.toThrow('Check View again')
      await expect(proxy.checkOfficialMapView(view)).resolves.toMatchObject({status: 'complete'})
      expect(reads).toHaveBeenCalledTimes(2)
    } finally { proxy.close() }
  })

  it('invalidating settings cancels both a shared hash and its waiting retry', async () => {
    const { store, packagePath } = await managedFixture()
    const settings = await store.saveAppSettings(createPackageDraft(packagePath))
    const proxy = createProxy(async () => settings)
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    const started = deferred<void>()
    const stream = fs.createReadStream(packagePath).pause()
    const reads = vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      started.resolve()
      return stream
    })
    try {
      const first = proxy.checkOfficialMapView(view)
      await started.promise
      const checks = Promise.allSettled([first, proxy.checkOfficialMapView(view)])
      proxy.invalidateSettings()
      stream.resume()
      expect(await checks).toMatchObject([{status: 'rejected'}, {status: 'rejected'}])
      await expect(proxy.checkOfficialMapView(view)).resolves.toMatchObject({status: 'complete'})
      expect(reads).toHaveBeenCalledTimes(2)
    } finally {
      stream.destroy()
      proxy.close()
    }
  })

  it('accepts a moved view before the first full-file hash finishes', async () => {
    const { store, packagePath } = await managedFixture()
    const settings = await store.saveAppSettings(createPackageDraft(packagePath))
    const proxy = createProxy(async () => settings)
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    const started = deferred<void>()
    const stream = fs.createReadStream(packagePath).pause()
    const reads = vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      started.resolve()
      return stream
    })
    try {
      const first = proxy.checkOfficialMapView({...view, bounds: xyzTileBounds(view.zoom, TARGET_TILE.x + 1, TARGET_TILE.y)})
      await started.promise
      const checks = Promise.allSettled([first, proxy.checkOfficialMapView(view)])
      stream.resume()
      expect(await checks).toMatchObject([
        {status: 'rejected'}, {status: 'fulfilled', value: {status: 'complete', usableTiles: 1}},
      ])
      expect(reads).toHaveBeenCalledTimes(1)
    } finally {
      reads.mockRestore()
      stream.destroy()
      proxy.close()
    }
  })

  it('checks only the newest retry after movement while a previous tile is decoding', async () => {
    const { store, packagePath } = await createFixture(PNG_A)
    await store.saveAppSettings(createPackageDraft(packagePath))
    const started = deferred<void>()
    const release = deferred<boolean>()
    const load = vi.fn(() => store.loadAppSettings())
    const proxy = createProxy(load, { decodeOfficialMapTile: () => {
      started.resolve()
      return release.promise
    } })
    const view = {mapId: 'official_discovery_topo' as const, bounds: TARGET_BOUNDS, zoom: TARGET_TILE.z}
    try {
      const first = proxy.checkOfficialMapView(view)
      await started.promise
      const retries = Promise.allSettled([first, proxy.checkOfficialMapView(view),
        proxy.checkOfficialMapView({...view, bounds: xyzTileBounds(view.zoom, TARGET_TILE.x + 1, TARGET_TILE.y)})])
      release.resolve(true)
      expect(await retries).toMatchObject([
        {status: 'rejected'}, {status: 'rejected'},
        {status: 'fulfilled', value: {status: 'missing', usableTiles: 0}},
      ])
      expect(load).toHaveBeenCalledTimes(2)
    } finally { proxy.close() }
  })

  it('withdraws an in-flight view proof during mutation and permits a fresh proof afterward', async () => {
    const { store, packagePath } = await createFixture(PNG_A)
    await store.saveAppSettings(createPackageDraft(packagePath))
    const decoderStarted = deferred<void>()
    const firstDecode = deferred<boolean>()
    let decodeCount = 0
    const decodeTile = async () => {
      decodeCount += 1
      if (decodeCount === 1) {
        decoderStarted.resolve()
        return firstDecode.promise
      }
      return true
    }
    const proxy = createProxy(() => store.loadAppSettings(), { decodeOfficialMapTile: decodeTile })
    const view = {
      mapId: 'official_discovery_topo' as const,
      bounds: TARGET_BOUNDS,
      zoom: TARGET_TILE.z,
    }
    const mutationStarted = deferred<void>()
    const mutationFinished = deferred<void>()

    try {
      const staleProof = proxy.checkOfficialMapView(view)
      await decoderStarted.promise

      const mutation = proxy.withPackageMutation(async () => {
        mutationStarted.resolve()
        await mutationFinished.promise
      })
      await mutationStarted.promise

      firstDecode.resolve(true)
      await expect(staleProof).rejects.toThrow('package changed during the check')

      mutationFinished.resolve()
      await mutation

      await expect(proxy.checkOfficialMapView(view)).resolves.toMatchObject({
        status: 'complete',
        totalTiles: 1,
        usableTiles: 1,
      })
      expect(decodeCount).toBe(2)
    } finally {
      proxy.close()
    }
  })
})

/** Creates a settings store with the production decoder and a strict synthetic native-image seam. */
function createStore(userDataPath: string): SettingsStore {
  return createElectronSettingsStore({
    decodeOfficialMapTile: decodeOpaqueTile,
    now: () => new Date('2026-09-13T12:34:56.000Z'),
    safeStorage: createSafeStorage(),
    userDataPath,
  })
}

/** Creates the proxy with the same explicit decoder seam used by the Node integration tests. */
function createProxy(
  loadSettings: () => Promise<AppSettings>,
  options: {
    readonly powerMonitor?: EventEmitter
    readonly decodeOfficialMapTile?: (bytes: Uint8Array, format: string) => boolean | Promise<boolean>
  } = {},
): MapProxy {
  return createElectronOfficialMapProxy({
    ...(temporaryDirectory && {userDataPath: temporaryDirectory}),
    ...(options.powerMonitor && {powerMonitor: options.powerMonitor}),
    decodeBitmap: stripedBitmap,
    decodeOfficialMapTile: options.decodeOfficialMapTile ?? decodeOpaqueTile,
    fetch: (async () => {
      throw new Error('Network fallback must not be used by this probe.')
    }) as typeof fetch,
    loadSettings,
  })
}

/** Exercise Linux local storage eligibility over a real database on every build host. */
async function managedFixture() {
  const root = await fs.promises.realpath(await mkdtemp(path.join(tmpdir(), 'sartracker-managed-')))
  temporaryDirectory = root
  const directory = path.join(root, 'official-map-packages')
  await mkdir(directory)
  const packagePath = path.join(directory, 'official_discovery_topo.mbtiles')
  createMbtilesPackage(packagePath, [{ x: TARGET_TILE.x, y: TARGET_TILE.y, bytes: PNG_A }])
  vi.spyOn(os, 'platform').mockReturnValue('linux')
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 2000)
  vi.spyOn(fs, 'statfsSync').mockReturnValue({...fs.statfsSync(directory), type: 0xef53})
  return {packagePath, store: createStore(root)}
}

/** Creates one fixture package and its temporary owning directory. */
async function createFixture(
  tileBytes: Uint8Array,
  tile: {x: number; y: number} = TARGET_TILE,
): Promise<{ readonly packagePath: string; readonly store: SettingsStore }> {
  const rootPath = await mkdtemp(path.join(tmpdir(), 'sartracker-map-freshness-'))
  temporaryDirectory = rootPath
  const packagePath = path.join(rootPath, 'package.mbtiles')
  createMbtilesPackage(packagePath, [{ ...tile, bytes: tileBytes }])
  return { packagePath, store: createStore(rootPath) }
}

/** Creates a settings draft that registers one Discovery MBTiles package. */
function createPackageDraft(packagePath: string) {
  const draft = createSettingsDraft(DEFAULT_APP_SETTINGS)
  return {
    ...draft, dataSource: {...draft.dataSource},
    officialMaps: {...draft.officialMaps, packages: [{sourceType: 'mbtiles', mapId: 'official_discovery_topo', packagePath}]},
  }
}

/** Creates a disposable MBTiles package with caller-controlled tile rows. */
function createMbtilesPackage(
  packagePath: string,
  tiles: readonly { readonly x: number; readonly y: number; readonly bytes: Uint8Array }[],
): void {
  const db = new Database(packagePath)
  try {
    db.exec(`
      CREATE TABLE metadata (name TEXT NOT NULL, value TEXT NOT NULL);
      CREATE TABLE tiles (
        zoom_level INTEGER NOT NULL,
        tile_column INTEGER NOT NULL,
        tile_row INTEGER NOT NULL,
        tile_data BLOB NOT NULL
      );
    `)
    const insertMetadata = db.prepare('INSERT INTO metadata (name, value) VALUES (?, ?)')
    insertMetadata.run('name', 'WAR-11 durable synthetic package')
    insertMetadata.run('format', 'png')
    insertMetadata.run(
      'bounds',
      `${PACKAGE_BOUNDS.west},${PACKAGE_BOUNDS.south},${PACKAGE_BOUNDS.east},${PACKAGE_BOUNDS.north}`,
    )
    insertMetadata.run('minzoom', String(TARGET_TILE.z))
    insertMetadata.run('maxzoom', String(TARGET_TILE.z))
    const insertTile = db.prepare(
      'INSERT INTO tiles (zoom_level, tile_column, tile_row, tile_data) VALUES (?, ?, ?, ?)',
    )
    for (const tile of tiles) {
      insertTile.run(TARGET_TILE.z, tile.x, xyzToTmsY(TARGET_TILE.z, tile.y), Buffer.from(tile.bytes))
    }
  } finally {
    db.close()
  }
}

/** Provides the narrow safeStorage contract without real credentials. */
function createSafeStorage() {
  return {
    decryptString: (encrypted: Buffer) => encrypted.toString('utf8'),
    encryptString: (plainText: string) => Buffer.from(plainText, 'utf8'),
    getSelectedStorageBackend: () => 'basic_text',
    isEncryptionAvailable: () => true,
  }
}

/** Uses the production decoder with a strict synthetic nativeImage boundary for Node tests. */
function decodeOpaqueTile(bytes: Uint8Array, format: string): boolean {
  return decodeOfficialMapTile(bytes, format, createOpaqueNativeImage())
}

/** Supplies a deterministic opaque 256x256 native-image stand-in for the Node unit seam. */
function createOpaqueNativeImage(): NativeImageApi {
  return {
    createFromBuffer: () => ({
      getSize: () => ({ width: 256, height: 256 }),
      isEmpty: () => false,
      toBitmap: () => {
        const bitmap = Buffer.alloc(256 * 256 * 4)
        for (let offset = 3; offset < bitmap.length; offset += 4) bitmap[offset] = 0xff
        return bitmap
      },
    }),
  }
}

type NativeImageApi = {
  readonly createFromBuffer: (bytes: Buffer) => {
    readonly getSize: () => { readonly width: number; readonly height: number }
    readonly isEmpty: () => boolean
    readonly toBitmap: () => Buffer
  }
}

/** Converts one XYZ tile coordinate into the WGS84 tile footprint. */
function xyzTileBounds(z: number, x: number, y: number): Bounds {
  const dimension = 2 ** z
  const longitude = (column: number) => (column / dimension) * 360 - 180
  const latitude = (row: number) =>
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * row) / dimension))) * 180) / Math.PI
  // The qualification contract treats a boundary as belonging to the
  // adjacent tile, so keep this test view just inside one tile footprint.
  const epsilon = 1e-7
  return {
    west: longitude(x) + epsilon,
    south: latitude(y + 1) + epsilon,
    east: longitude(x + 1) - epsilon,
    north: latitude(y) - epsilon,
  }
}

/** Converts the slippy-map row used by the proxy into the MBTiles TMS row. */
function xyzToTmsY(z: number, xyzY: number): number {
  return 2 ** z - 1 - xyzY
}

/** Builds a valid opaque 256x256 RGBA PNG for package verification. */
function createOpaquePng(pixel: readonly [number, number, number, number]): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(256, 0)
  ihdr.writeUInt32BE(256, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const raw = Buffer.alloc(256 * (1 + 256 * pixel.length))
  for (let row = 0; row < 256; row += 1) {
    const rowOffset = row * (1 + 256 * pixel.length)
    for (let column = 0; column < 256; column += 1) {
      const pixelOffset = rowOffset + 1 + column * pixel.length
      for (let channel = 0; channel < pixel.length; channel += 1) {
        raw[pixelOffset + channel] = pixel[channel]!
      }
    }
  }
  return Buffer.concat([
    signature,
    createPngChunk('IHDR', ihdr),
    createPngChunk('IDAT', deflateSync(raw)),
    createPngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Encodes one PNG chunk with its standard CRC. */
function createPngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii')
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  typeBytes.copy(chunk, 4)
  Buffer.from(data).copy(chunk, 8)
  chunk.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])), 8 + data.length)
  return chunk
}

/** Calculates the standard PNG CRC over a chunk type and payload. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}
