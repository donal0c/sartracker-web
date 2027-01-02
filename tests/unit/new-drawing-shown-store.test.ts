import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

import { buildLayerCatalogTree } from '../../src/features/layers/layer-catalog-builder'
import { MAP_TOOLS_GROUP_NODE_ID } from '../../src/features/layers/layer-catalog-ids'
import { getDrawingBearingNotice } from '../../src/features/drawings/drawing-bearings'
import { buildDrawingInput, createBearingLineDraft, createDraftFromDrawing } from '../../src/features/drawings/drawing-builders'
import { projectReplayMap } from '../../src/features/mission-review/replay-map-projection'
import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { withTwoAdmins } from './helpers/two-admin-approval'

/**
 * Saving a new drawing and showing its layer is one store transaction
 * [DON-406]. These run the real SQLite store and the real IPC handler.
 */

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
type Row = { readonly nodeId: string; readonly isVisible: boolean; readonly displayOrder: number; readonly parentNodeId: string | null }
type Store = {
  readonly close: () => void
  readonly info: () => Promise<{ readonly database_path: string }>
  readonly createMission: (input: { readonly name: string; first_day?: string }) => Promise<{ readonly id: string }>
  readonly listOutings: (id: string) => Promise<readonly { id: string }[]>
  readonly finishMission: (missionId: string) => Promise<unknown>
  readonly finalizeMission: (missionId: string) => Promise<unknown>
  readonly unlockFinalizedMission: (input: { readonly mission_id: string; readonly admin_name: string; readonly reason: string }) => Promise<unknown>
  readonly upsertDrawing: (input: Record<string, unknown>) => Promise<Drawing>
  readonly createDrawingShown: (input: unknown) => Promise<{ readonly drawing: Drawing; readonly catalogEntries: readonly Row[] }>
  readonly listDrawings: (missionId: string) => Promise<readonly Drawing[]>
  readonly listLayerCatalogMetadata: (missionId: string) => Promise<readonly Row[]>
  readonly patchLayerCatalogMetadata: (input: unknown) => Promise<readonly Row[]>
  readonly listMissionEvents: (missionId: string) => Promise<readonly { readonly event_type: string; readonly details_json: string | null }[]>
}
const { createElectronMissionStore: openMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string; readonly readAdminRoster?: () => Promise<readonly string[]> }) => Store
}

/** Every later call is one that two synthetic admins approved; who may change a closed search is tested elsewhere [DON-220]. */
const createElectronMissionStore: typeof openMissionStore = (options) => withTwoAdmins(openMissionStore(options))
const { registerNewDrawingSaveIpcHandler } = require('../../electron/new-drawing-save-ipc.cjs') as {
  readonly registerNewDrawingSaveIpcHandler: (input: {
    readonly ipcMain: { readonly handle: (channel: string, handler: (event: unknown, ...args: readonly unknown[]) => unknown) => void }
    readonly channel: string
    readonly missionStore: Pick<Store, 'createDrawingShown'>
    readonly validateIpcSender: (event: unknown) => void
  }) => void
}

const LINES = 'layer:drawings:line'
const SEARCH_AREAS = 'layer:drawings:search-area'
const LINE_GEOMETRY = '{"type":"LineString","coordinates":[[-6.3,53.1],[-6.2,53.2]]}'
const item = (id: string) => `feature:drawing:${id}`

let store: Store | null = null
let userDataPath: string | null = null

async function createStore(): Promise<Store> {
  userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-new-drawing-'))
  store = createElectronMissionStore({ userDataPath, readAdminRoster: async () => ['Duty Admin'] })
  return store
}

afterEach(async () => {
  store?.close()
  store = null
  if (userDataPath !== null) await rm(userDataPath, { recursive: true, force: true })
  userDataPath = null
})

const line = (missionId: string, name: string, extra: Record<string, unknown> = {}) => ({
  mission_id: missionId, type: 'line', name, display_order: 7, geometry_json: LINE_GEOMETRY, ...extra,
})
const hide = (nodeId: string, parentNodeId: string | null, nodeKind: string, displayOrder = 0) => ({
  nodeId, parentNodeId, nodeKind, isVisible: false, defaults: { isVisible: true, alias: null, displayOrder },
})
const saved = async (missionId: string) => Object.fromEntries(
  (await store!.listLayerCatalogMetadata(missionId)).map((row) => [row.nodeId, row.isVisible]),
)
const eventTypes = async (missionId: string) => (await store!.listMissionEvents(missionId)).map((event) => event.event_type)

describe('where a new drawing is placed in the order [DON-493]', () => {
  it('goes after every current drawing when the map asked for a place already taken, and keeps a free later place', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Order' })
    await missionStore.upsertDrawing(line(mission.id, 'Saved'))
    const placed = async (name: string, displayOrder: number) => (await missionStore.createDrawingShown(line(mission.id, name, { display_order: displayOrder }))).drawing.display_order
    expect(await placed('Map had not loaded', 1)).toBe(8)
    expect(await placed('Same place again', 8)).toBe(9)
    expect(await placed('Free place', 20)).toBe(20)
  })
})

describe('recorded bearing evidence [DON-399]', () => {
  it('keeps new model evidence and legacy values through descriptive edits, reopening SQLite and Replay', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Synthetic bearings' })
    const origin = [-9.5044, 52.0599] as const
    const oldGeometry = JSON.stringify({ type: 'LineString', coordinates: [origin, [-9.49, 52.059]] })
    const legacy = { mission_id: mission.id, display_order: 0, geometry_json: oldGeometry, distance_m: 1000 }
    const originals = [
      await missionStore.upsertDrawing({
        ...legacy, id: 'legacy-magnetic', type: 'bearing_line', name: 'Recorded magnetic',
        label: '1.00 km @ 94.5°T / 90.0°M',
        metadata_json: JSON.stringify({ kind: 'bearing_line', origin, inputBearingType: 'magnetic', inputBearing: 90, trueBearing: 94.5 }),
      }),
      await missionStore.upsertDrawing({
        ...legacy, id: 'legacy-true', type: 'line', name: 'Recorded map line',
        label: '1.00 km @ 94.5°T / 90.0°M',
        metadata_json: JSON.stringify({ kind: 'line', trueBearing: 94.5, magneticBearing: 90 }),
      }),
      await missionStore.upsertDrawing({
        ...legacy, id: 'unknown', type: 'bearing_line', name: 'Unknown source',
        label: 'Imported bearing',
      }),
      await missionStore.upsertDrawing({
        ...legacy, id: 'missing-distance', type: 'bearing_line', name: 'Missing distance', distance_m: null,
        label: 'Recorded 94.5°T / 90.0°M',
        metadata_json: JSON.stringify({ kind: 'bearing_line', origin, inputBearingType: 'magnetic', inputBearing: 90, trueBearing: 94.5 }),
      }),
      (await missionStore.createDrawingShown(buildDrawingInput({
        missionId: mission.id, displayOrder: 1, draft: {
          ...createBearingLineDraft(origin), name: 'Recorded WMM', observationDate: '2026-12-04',
          inputBearingType: 'magnetic', inputBearing: '90',
        },
      }))).drawing,
    ]

    const databasePath = (await missionStore.info()).database_path
    missionStore.close()
    store = null
    const raw = new Database(databasePath)
    try {
      raw.prepare('UPDATE drawings SET metadata_json = ? WHERE id = ?').run('{unreadable legacy metadata', 'unknown')
    } finally {
      raw.close()
    }

    store = createElectronMissionStore({ userDataPath: userDataPath! })
    for (const original of await store.listDrawings(mission.id)) {
      const draft = createDraftFromDrawing(original)
      const renamed = buildDrawingInput({ missionId: mission.id, displayOrder: original.display_order, original,
        draft: { ...draft, name: `${original.name} renamed` },
      })
      await store.upsertDrawing(renamed)
    }
    store.close()
    store = createElectronMissionStore({ userDataPath: userDataPath! })
    const readback = await store.listDrawings(mission.id)
    const notices = ['Review plotted line', 'Review magnetic label', 'Bearing source unknown', 'Review plotted line', undefined]
    for (const [index, original] of originals.entries()) {
      const retained = readback.find((drawing) => drawing.id === original.id)!
      const expectedMetadata = original.id === 'unknown' ? '{unreadable legacy metadata' : original.metadata_json
      expect(retained).toMatchObject({
        name: `${original.name} renamed`, geometry_json: original.geometry_json,
        metadata_json: expectedMetadata, label: original.label, distance_m: original.distance_m,
      })
      const notice = notices[index]
      expect(getDrawingBearingNotice(retained)?.badge).toBe(notice)
      const db = new Database(databasePath, { readonly: true })
      try {
        const versions = db.prepare(`SELECT operation, state_json FROM mission_object_versions
          WHERE object_id = ? ORDER BY version_sequence`).all(original.id)
        expect(versions).toHaveLength(2)
        for (const version of versions) {
          const state = JSON.parse(version.state_json)
          expect(state).toMatchObject({ geometry_json: original.geometry_json, label: original.label, distance_m: original.distance_m })
          expect(state.metadata_json).toBe(version.operation === 'updated' ? expectedMetadata : original.metadata_json)
          const replay = projectReplayMap([], [{ object_type: 'drawing', object_id: original.id, operation: version.operation, state }])
          expect(replay.limitations).toEqual([])
          expect(replay.features.find((feature) => feature.properties?.featureKind === 'geometry')?.geometry)
            .toEqual(JSON.parse(original.geometry_json))
          const projectedLabel = replay.features.find((feature) => feature.properties?.featureKind === 'label')?.properties?.label
          expect(projectedLabel).toBe(notice === undefined ? original.label : `${notice} · ${state.name}`)
        }
      } finally {
        db.close()
      }
    }
  })
})

/** What the map draws: the tree the renderer builds from the saved rows. */
async function drawn(missionId: string): Promise<readonly string[]> {
  const root = buildLayerCatalogTree({
    missionId, devices: [], markers: [], helicopters: [], gpxImports: [], measurements: [],
    drawings: await store!.listDrawings(missionId) as never,
    metadataEntries: await store!.listLayerCatalogMetadata(missionId) as never,
  })
  return root.children.filter((group) => group.isVisible)
    .flatMap((group) => group.children.filter((layer) => layer.isVisible))
    .flatMap((layer) => layer.children.filter((child) => child.isVisible))
    .map((child) => child.label).sort()
}

describe('saving a new drawing and showing its layer is one store transaction [DON-406]', () => {
  it('opens a hidden layer for the new drawing and keeps the layer\'s other drawings hidden, with audit events', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Hidden Lines' })
    await missionStore.upsertDrawing(line(mission.id, 'Old A', { id: 'old-a' }))
    await missionStore.upsertDrawing(line(mission.id, 'Old B', { id: 'old-b', display_order: 3 }))
    // Lines was switched off with Old A shown under it and Old B already off.
    await missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [
      hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer'), hide(item('old-b'), LINES, 'feature_item'),
    ] })
    const eventsBefore = (await eventTypes(mission.id)).length

    const result = await missionStore.createDrawingShown(line(mission.id, 'New line'))

    expect(result.drawing).toMatchObject({ mission_id: mission.id, type: 'line', name: 'New line' })
    expect(await saved(mission.id)).toEqual({ [LINES]: true, [item('old-a')]: false, [item('old-b')]: false })
    expect(await drawn(mission.id)).toEqual(['New line'])
    // The rows it changed come back, so the renderer never has to guess.
    expect(result.catalogEntries.map((row) => [row.nodeId, row.isVisible]).sort()).toEqual([[item('old-a'), false], [LINES, true]].sort())
    // A row first written for Old A keeps its place in the list.
    expect(result.catalogEntries.find((row) => row.nodeId === item('old-a'))).toMatchObject({ displayOrder: 7, parentNodeId: LINES })
    const added = (await eventTypes(mission.id)).slice(eventsBefore)
    expect(added.filter((type) => type === 'layer_catalog_metadata_updated')).toHaveLength(2)
    expect(added.filter((type) => type !== 'layer_catalog_metadata_updated')).toHaveLength(1)
  })

  it('opens a hidden Map Tools group and keeps everything else under it hidden', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Hidden Map Tools' })
    await missionStore.upsertDrawing(line(mission.id, 'Old line', { id: 'old-line' }))
    await missionStore.upsertDrawing({ id: 'area-1', mission_id: mission.id, type: 'search_area', name: 'Sector 1', display_order: 0, geometry_json: '{"type":"Polygon","coordinates":[[[-6.3,53.1],[-6.2,53.1],[-6.2,53.2],[-6.3,53.1]]]}' })
    await missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(MAP_TOOLS_GROUP_NODE_ID, 'root:mission-catalog', 'group')] })

    await missionStore.createDrawingShown(line(mission.id, 'New line'))

    const rows = await saved(mission.id)
    expect(rows[MAP_TOOLS_GROUP_NODE_ID]).toBe(true)
    expect(rows[item('old-line')]).toBe(false)
    expect(rows[SEARCH_AREAS]).toBe(false)
    expect(rows['layer:markers:clues']).toBe(false)
    expect(rows['layer:map-tools:measurements']).toBe(false)
    expect(rows[LINES]).not.toBe(false)
    expect(await drawn(mission.id)).toEqual(['New line'])
  })

  it('a layer row it writes for the first time takes the order the catalog shows it in', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Layer Order' })
    await missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(MAP_TOOLS_GROUP_NODE_ID, 'root:mission-catalog', 'group')] })
    const result = await missionStore.createDrawingShown(line(mission.id, 'New line'))

    const shown = buildLayerCatalogTree({ missionId: mission.id, devices: [], markers: [], drawings: [], helicopters: [], gpxImports: [], measurements: [], metadataEntries: [] })
    const mapTools = shown.children.find((group) => group.id === MAP_TOOLS_GROUP_NODE_ID)!
    const expected = mapTools.children.filter((layer) => layer.id !== LINES).map((layer) => [layer.id, layer.displayOrder]).sort()
    const written = result.catalogEntries.filter((row) => row.nodeId.startsWith('layer:')).map((row) => [row.nodeId, row.displayOrder]).sort()
    expect(written).toEqual(expected)
  })

  it('writes no layer rows and no layer events when the layer is already shown', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Shown Lines' })
    const result = await missionStore.createDrawingShown(line(mission.id, 'New line'))
    expect(result.catalogEntries).toEqual([])
    expect(await saved(mission.id)).toEqual({})
    expect(await eventTypes(mission.id)).not.toContain('layer_catalog_metadata_updated')
  })

  it('a hide that reached the store first is undone for the layer by the save, so the new drawing is never left hidden [DON-406 r5]', async () => {
    // Codex review round 5: Layers was asked to hide Lines, then a line was saved.
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Hide Then Draw' })
    await missionStore.upsertDrawing(line(mission.id, 'Old line', { id: 'old-line' }))
    await missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [
      hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer'), hide(item('old-line'), LINES, 'feature_item'),
    ] })
    await missionStore.createDrawingShown(line(mission.id, 'New line'))
    expect(await drawn(mission.id)).toEqual(['New line'])
  })

  it('saves nothing at all, and records nothing, when showing the layer fails', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Rollback' })
    await missionStore.upsertDrawing(line(mission.id, 'Old line', { id: 'old-line' }))
    await missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] })
    const eventsBefore = await eventTypes(mission.id)
    // The drawing and the sibling's hidden row are written first; the layer row is refused last.
    const fault = new Database(path.join(userDataPath!, 'mission-store.sqlite'))
    fault.exec(`CREATE TRIGGER refuse_lines_reveal BEFORE UPDATE ON layer_catalog_entries
      WHEN NEW.node_id = '${LINES}' AND NEW.is_visible = 1
      BEGIN SELECT RAISE(ABORT, 'disk unavailable'); END`)
    fault.close()

    await expect(missionStore.createDrawingShown(line(mission.id, 'New line'))).rejects.toThrow(/disk unavailable/u)

    expect((await missionStore.listDrawings(mission.id)).map((drawing) => drawing.name)).toEqual(['Old line'])
    expect(await saved(mission.id)).toEqual({ [LINES]: false })
    expect(await eventTypes(mission.id)).toEqual(eventsBefore)
  })

  it('refuses a drawing that already exists: this save is only for new drawings', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'Existing' })
    await missionStore.upsertDrawing(line(mission.id, 'Old line', { id: 'old-line' }))
    await expect(missionStore.createDrawingShown(line(mission.id, 'Renamed', { id: 'old-line' }))).rejects.toThrow(/already exists/u)
    expect((await missionStore.listDrawings(mission.id)).map((drawing) => drawing.name)).toEqual(['Old line'])
  })

  it('a save for a mission that was finished before it arrived is refused, and the next mission is untouched [DON-406 r5]', async () => {
    // Codex review round 5: a save made in mission A changed Lines in mission B.
    const missionStore = await createStore()
    const missionA = await missionStore.createMission({ name: 'Mission A' })
    const savedInA = line(missionA.id, 'Line for A')
    await missionStore.finishMission(missionA.id)
    const missionB = await missionStore.createMission({ name: 'Mission B' })
    await missionStore.patchLayerCatalogMetadata({ missionId: missionB.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] })
    const eventsB = await eventTypes(missionB.id)

    await expect(missionStore.createDrawingShown(savedInA)).rejects.toThrow(/not the mission that is running/u)

    expect(await missionStore.listDrawings(missionA.id)).toEqual([])
    expect(await missionStore.listDrawings(missionB.id)).toEqual([])
    expect(await saved(missionB.id)).toEqual({ [LINES]: false })
    expect(await eventTypes(missionB.id)).toEqual(eventsB)
  })
})

describe('a new drawing is saved only into the mission that is running [DON-406 r6]', () => {
  it('refuses a mission unlocked for correction: corrections never add drawings, and the running mission is untouched', async () => {
    // Codex review round 6: with B running and A finished and unlocked, a save addressed to A drew in A.
    const missionStore = await createStore()
    const missionA = await missionStore.createMission({ name: 'Mission A' })
    await missionStore.finishMission(missionA.id)
    await missionStore.finalizeMission(missionA.id)
    await missionStore.unlockFinalizedMission({ mission_id: missionA.id, admin_name: 'Duty Admin', reason: 'Correct a search pass.' })
    const missionB = await missionStore.createMission({ name: 'Mission B' })
    const eventsA = await eventTypes(missionA.id)

    await expect(missionStore.createDrawingShown(line(missionA.id, 'Line for A'))).rejects.toThrow(/not the mission that is running/u)

    expect(await missionStore.listDrawings(missionA.id)).toEqual([])
    expect(await eventTypes(missionA.id)).toEqual(eventsA)
    expect(await missionStore.listDrawings(missionB.id)).toEqual([])
    // The running mission, paused or not, still takes new drawings.
    expect((await missionStore.createDrawingShown(line(missionB.id, 'Line for B'))).drawing.name).toBe('Line for B')
  })
})

describe('the new-drawing save IPC handler [DON-406]', () => {
  const CHANNEL = 'sartracker:mission-store:create-drawing-shown'
  const trusted = { senderFrame: { url: 'file:///app/index.html' } }
  function handlerFor(missionStore: Store) {
    const handlers = new Map<string, (event: unknown, ...args: readonly unknown[]) => unknown>()
    registerNewDrawingSaveIpcHandler({
      ipcMain: { handle: (channel, handler) => { handlers.set(channel, handler) } },
      channel: CHANNEL,
      missionStore,
      validateIpcSender: (event) => {
        if ((event as typeof trusted).senderFrame?.url !== trusted.senderFrame.url) throw new Error('Blocked Electron IPC request from an unknown renderer.')
      },
    })
    return handlers.get(CHANNEL)!
  }

  it('accepts a selected day through the new area IPC and rejects another mission’s day [DON-100]', async () => {
    const store = await createStore()
    const mission = await store.createMission({ name: 'Training', first_day: 'Monday' })
    const [day] = await store.listOutings(mission.id)
    const area = { mission_id: mission.id, type: 'search_area', display_order: 0, name: 'North ridge',
      geometry_json: '{"type":"Polygon","coordinates":[[[-9,52],[-9.1,52],[-9.1,52.1],[-9,52]]]}' }
    const save = async (id: string) => handlerFor(store)(trusted, { ...area, search_day_ids_json: JSON.stringify([id]) })
    await expect(save('another')).rejects.toThrow(/this mission/u)
    expect(await store.listDrawings(mission.id)).toEqual([])
    await expect(save(day!.id)).resolves.toMatchObject({ drawing: { search_day_ids_json: JSON.stringify([day!.id]) } })
  })

  it('saves through the store and returns the drawing with the layer rows it changed', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'IPC Save' })
    await missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] })
    const result = await handlerFor(missionStore)(trusted, line(mission.id, 'New line')) as Awaited<ReturnType<Store['createDrawingShown']>>
    expect(result.drawing.name).toBe('New line')
    expect(result.catalogEntries.map((row) => [row.nodeId, row.isVisible])).toEqual([[LINES, true]])
  })

  it('refuses an unknown sender and anything that is not exactly a drawing, saving nothing', async () => {
    const missionStore = await createStore()
    const mission = await missionStore.createMission({ name: 'IPC Refusals' })
    const handler = handlerFor(missionStore)
    const refused = async (event: unknown, input: unknown, message: RegExp) => {
      await expect((async () => handler(event, input))()).rejects.toThrow(message)
      expect(await missionStore.listDrawings(mission.id)).toEqual([])
    }
    await refused({ senderFrame: { url: 'https://elsewhere.example/' } }, line(mission.id, 'New line'), /unknown renderer/u)
    await refused(trusted, null, /invalid/u)
    await refused(trusted, [line(mission.id, 'New line')], /invalid/u)
    await refused(trusted, { ...line(mission.id, 'New line'), missionId: 'another-mission' }, /unsupported field: missionId/u)
    await refused(trusted, { ...line(mission.id, 'New line'), catalogEntries: [] }, /unsupported field: catalogEntries/u)
    await refused(trusted, line('', 'New line'), /mission/iu)
  })
})
