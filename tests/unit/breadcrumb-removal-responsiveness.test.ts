import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { performance } from 'node:perf_hooks'

import { expect, it } from 'vitest'

import { createBreadcrumbRemovalFeatures } from '../../src/features/breadcrumb-removals/breadcrumb-removal-overlay'
import { createRemovedTrails, cutRemovedTrails } from '../../src/features/breadcrumb-removals/removed-trails'
import { hashFix, hashSourceId } from '../../shared/fix-identity.mjs'
import { createTrailBoundaries } from '../../shared/trail-path.mjs'
import { syncTrackingOverlay } from '../../src/features/tracking/sync-tracking-overlay'
import { createFakeSourceEvents } from '../support/fake-source-events'
import { assertReleaseResponsiveness } from '../support/release-responsiveness'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs')
const { readTrailBoundaries } = require('../../electron/trail-boundaries.cjs')

/** Only what the tracking layer needs of a map, counting partial updates. */
function createSourceMap() {
  let updates = 0
  const made = new Map<string, object>()
  const layers = new Map<string, object>()
  return {
    updates: () => updates,
    getSource: (id: string) => made.get(id),
    addSource: (id: string) => made.set(id, { ...createFakeSourceEvents(), setData: () => undefined, updateData: () => { updates += 1 },
      loadTile: async () => undefined, abortTile: async () => undefined, unloadTile: async () => undefined }),
    getLayer: (id: string) => layers.get(id), addLayer: (layer: { id: string }) => layers.set(layer.id, layer),
    getFilter: () => undefined, setFilter: () => undefined, getPaintProperty: () => undefined, setPaintProperty: () => undefined,
    isSourceLoaded: () => true, refreshTiles: () => undefined,
  }
}

const START = Date.parse('2026-12-01T08:00:00.000Z')
const PEOPLE = 20
const EACH = 10_000

it('removes, reads and puts back the most breadcrumbs allowed without holding up the app', async () => {
  const userDataPath = mkdtempSync(path.join(tmpdir(), 'sar-crumb-load-'))
  const store = createElectronMissionStore({ userDataPath })
  try {
    const { id: missionId } = await store.createMission({ name: 'Synthetic', start_time: new Date(START).toISOString() })
    for (let person = 0; person < PEOPLE; person += 1) {
      await store.upsertDevice({ mission_id: missionId, device_id: `d${person}`, name: `d${person}`, color: '#123456', status: 'online' })
    }
    const { database_path: databasePath } = await store.info()
    const seed = new Database(databasePath)
    const add = seed.prepare(`INSERT INTO positions (id, mission_id, source_position_id, device_id, lat, lon, timestamp, timestamp_source,
      received_at, timestamp_provenance_recorded_at, data_origin) VALUES (?, ?, ?, ?, 52, ?, ?, 'fix', ?, ?, 'live')`)
    seed.transaction(() => {
      for (let person = 0; person < PEOPLE; person += 1) for (let index = 0; index < EACH; index += 1) {
        const time = new Date(START + index * 1_000).toISOString()
        add.run(`${person}-${index}-0000-4000-8000-00000000`, missionId, `${person}-${index}`, `d${person}`, -9 + index * 1e-6, time, time, time)
      }
    })()
    seed.close()

    /** Longest time the app's own thread was busy while this ran. */
    const held = async <T,>(run: () => Promise<T>) => {
      let longest = 0
      let last = performance.now()
      const beat = () => { const now = performance.now(); longest = Math.max(longest, now - last - 5); last = now }
      const timer = setInterval(beat, 5)
      try { const value = await run(); beat(); return { value, longest } } finally { clearInterval(timer) }
    }
    const preview = await held(() => store.previewBreadcrumbRemoval({ missionId, mode: 'inside_shape', shape: [[-9.1, 51.9], [-8.9, 51.9], [-8.9, 52.1], [-9.1, 52.1]] }))
    expect(preview.value.positionCount).toBe(PEOPLE * EACH)
    const describeRemoval = await held(() => store.readClosedEditSubject('breadcrumb_removal', { missionId, token: preview.value.token }))
    const confirm = await held(() => store.confirmBreadcrumbRemoval({ missionId, token: preview.value.token, reason: 'Synthetic' }))
    const read = await held(() => store.readBreadcrumbRemovals(missionId))
    const describeRestore = await held(() => store.readClosedEditSubject('breadcrumb_restore', { missionId, removalId: confirm.value.removalId }))
    expect(describeRestore.value.positionCount).toBe(PEOPLE * EACH)
    expect(read.value.hiddenCount).toBe(PEOPLE * EACH)

    // What the window does with the answer, one step at a time.
    const step = (run: () => unknown) => { const from = performance.now(); run(); return performance.now() - from }
    const removed = createRemovedTrails(read.value)!
    const cuts = cutRemovedTrails(createTrailBoundaries([], [], [], [], []), removed)
    const reader = new Database(databasePath, { readonly: true })
    const pieces = step(() => {
      const readCuts = readTrailBoundaries(reader, missionId)
      // One long track can be rebuilt in many pieces. Each must not read it all again.
      for (let piece = 0; piece < 500; piece += 1) expect(readCuts.removedAt('d0').length).toBe(EACH)
    })
    reader.close()
    // Everybody on a long trail: taking up the stored line, then polls that each bring everybody a new fix.
    const crumb = (person: number, index: number) => ({ id: `${person}-${index}`, device_id: `d${person}`, lat: 52, lon: -9 + index * 1e-5,
      timestamp: new Date(START + index * 1_000 + 500).toISOString(), accuracy: 5 }) as never
    const stored = Array.from({ length: 4_500 }, (_, index) => index)
    const longState = { ...read.value, devices: read.value.devices.map((device: { deviceId: string }) => {
      const person = device.deviceId.slice(1)
      return { ...device, trail: {
        known: Float64Array.from(Array.from({ length: EACH }, (_, index) => hashFix(`${person}-${index}`, START + index * 1_000 + 500, -9 + index * 1e-5, 52))).sort(),
        sources: Float64Array.from(stored, index => hashSourceId(`${person}-${index}`)), times: Float64Array.from(stored, index => START + index * 1_000 + 500),
        xy: Float64Array.from(stored.flatMap(index => [-9 + index * 1e-5, 52])), accuracy: new Float64Array(4_500).fill(5), jumps: new Uint8Array(4_500),
      } }
    }) }
    const long = createRemovedTrails(longState)!
    let trail = Array.from({ length: PEOPLE * 5_000 }, (_, index) => crumb(Math.floor(index / 5_000), index % 5_000))
    const line = step(() => long.draw(trail))
    let poll = 0
    for (let round = 0; round < 10; round += 1) {
      trail = [...trail, ...Array.from({ length: PEOPLE }, (_, person) => crumb(person, EACH + round))]
      poll = Math.max(poll, step(() => long.draw(trail)))
    }
    expect(long.draw(trail)).toHaveLength(PEOPLE * 4_510)
    // Storage answers again with no new fix: the whole step from that answer to the map's partial update.
    const shared = { devices: [], positions: [], breadcrumbs: trail }
    const show = (removedTrails: typeof long) => ({ ...shared, removedTrails,
      trailBoundaries: cutRemovedTrails(createTrailBoundaries([], [], [], [], []), removedTrails) }) as never
    const map = createSourceMap()
    syncTrackingOverlay(map as never, show(long), [], [], true)
    const reread = step(() => syncTrackingOverlay(map as never, show(createRemovedTrails(longState)!), [], [], true))
    expect(map.updates()).toBe(1)
    const unchanged = show(long)
    syncTrackingOverlay(map as never, unchanged, [], [], true)
    const idle = step(() => syncTrackingOverlay(map as never, unchanged, [], [], true))
    expect(map.updates()).toBe(2)
    const steps = {
      pieces,
      preview: preview.longest, confirm: confirm.longest, read: read.longest,
      describeRemoval: describeRemoval.longest, describeRestore: describeRestore.longest,
      index: step(() => createRemovedTrails(read.value)),
      cuts: step(() => { for (let person = 0; person < PEOPLE; person += 1) cuts(`d${person}`) }),
      line, poll, reread, idle,
      overlay: step(() => structuredClone(createBreadcrumbRemovalFeatures({ record: read.value, preview: null, showRemoved: true,
        draft: { mode: 'outside_areas', areaIds: [], spots: [], deviceIds: null, from: '', to: '', reason: '' } }))),
      restore: (await held(() => store.restoreBreadcrumbRemoval({ missionId, removalId: confirm.value.removalId }))).longest,
    }
    process.stdout.write(`Breadcrumb removal responsiveness: ${JSON.stringify(steps)}\n`)
    assertReleaseResponsiveness(() => { for (const [name, milliseconds] of Object.entries(steps)) expect(milliseconds, name).toBeLessThan(200) })
  } finally {
    await store.prepareClose()
    store.close()
    rmSync(userDataPath, { recursive: true, force: true })
  }
}, 60_000)
