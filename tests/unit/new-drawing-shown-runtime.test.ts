import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

import type { DrawingRuntimeState } from '../../src/features/drawings/drawing-store'
import { startDrawingRuntime } from '../../src/features/drawings/start-drawing-runtime'
import { MAP_TOOLS_GROUP_NODE_ID } from '../../src/features/layers/layer-catalog-ids'
import { applyLayerCatalogController, applyLayerCatalogRuntime, useLayerCatalogStore } from '../../src/features/layers/layer-catalog-store'
import { queueLayerSubtreeVisibility } from '../../src/features/layers/layer-subtree-visibility'
import { clearDrawingFailure, currentVisibilitySaveError, reportDrawingFailure, useLayerVisibilitySaveStore } from '../../src/features/layers/layer-visibility-save-store'
import { useLayerVisibilityStore } from '../../src/features/layers/layer-visibility-store'
import { saveNewDrawingShown } from '../../src/features/layers/new-drawing-save'
import { startLayerCatalogRuntime } from '../../src/features/layers/start-layer-catalog-runtime'
import { useMissionStore } from '../../src/features/mission/mission-store'

/**
 * The whole path for saving a new drawing [DON-406]: the real drawing runtime
 * and catalog runtime, over the real IPC handler and the real SQLite store.
 * The only stand-in is the wire between renderer and main: calls are cloned
 * and delivered in the order sent, as Electron does, and can be held there.
 */

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
type Handler = (event: unknown, ...args: readonly unknown[]) => unknown
type Store = Record<string, (...args: readonly never[]) => Promise<never>> & { readonly close: () => void }
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => Store
}
const { registerNewDrawingSaveIpcHandler } = require('../../electron/new-drawing-save-ipc.cjs') as {
  readonly registerNewDrawingSaveIpcHandler: (input: {
    readonly ipcMain: { readonly handle: (channel: string, handler: Handler) => void }
    readonly channel: string
    readonly missionStore: Store
    readonly validateIpcSender: (event: unknown) => void
  }) => void
}

const SAVE_NEW_DRAWING = 'sartracker:mission-store:create-drawing-shown'
const LIST_METADATA = 'sartracker:layer-catalog-store:list-metadata'
const PATCH_METADATA = 'sartracker:layer-catalog-store:patch-metadata'
const LINES = 'layer:drawings:line'
const LINE_GEOMETRY = '{"type":"LineString","coordinates":[[-6.3,53.1],[-6.2,53.2]]}'
const item = (id: string) => `feature:drawing:${id}`
const hide = (nodeId: string, parentNodeId: string | null, nodeKind: string) => ({
  nodeId, parentNodeId, nodeKind, isVisible: false, defaults: { isVisible: true, alias: null, displayOrder: 0 },
})
const settle = async () => { for (let round = 0; round < 20; round += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

let store: Store | null = null
let userDataPath: string | null = null

afterEach(async () => {
  store?.close()
  store = null
  if (userDataPath !== null) await rm(userDataPath, { recursive: true, force: true })
  userDataPath = null
  useLayerVisibilitySaveStore.setState(useLayerVisibilitySaveStore.getInitialState())
  useLayerCatalogStore.setState(useLayerCatalogStore.getInitialState())
  useMissionStore.setState({ currentMission: null })
})

/** The app's drawing and layer runtimes over the real store, with the wire to main under test control. */
async function startApp() {
  userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-new-drawing-runtime-'))
  const missionStore = createElectronMissionStore({ userDataPath })
  store = missionStore

  const handlers = new Map<string, Handler>()
  const ipcMain = { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler) } }
  const trusted = { senderFrame: { url: 'file:///app/index.html' } }
  const validateIpcSender = (event: unknown) => { if (event !== trusted) throw new Error('Blocked Electron IPC request from an unknown renderer.') }
  registerNewDrawingSaveIpcHandler({ ipcMain, channel: SAVE_NEW_DRAWING, missionStore, validateIpcSender })
  // As main.cjs registers the layer catalog store: sender check, then the store method.
  ipcMain.handle(LIST_METADATA, (event, ...args) => { validateIpcSender(event); return missionStore.listLayerCatalogMetadata(...args as never[]) })
  ipcMain.handle(PATCH_METADATA, (event, ...args) => { validateIpcSender(event); return missionStore.patchLayerCatalogMetadata(...args as never[]) })

  // The wire: one queue, delivered and answered strictly in the order sent.
  let holding = false
  const waiting: Array<() => Promise<void>> = []
  let delivery: Promise<void> = Promise.resolve()
  const invoke = <T>(channel: string, ...args: readonly unknown[]): Promise<T> => new Promise<T>((resolve, reject) => {
    const cloned = structuredClone(args)
    const deliver = async () => {
      try { resolve(structuredClone(await handlers.get(channel)!(trusted, ...cloned)) as T) } catch (error) { reject(error as Error) }
    }
    if (holding) waiting.push(deliver)
    else delivery = delivery.then(deliver)
  })

  const catalog = await startLayerCatalogRuntime({
    layerCatalogStore: {
      listMetadata: (missionId) => invoke(LIST_METADATA, missionId),
      patchMetadata: (input) => invoke(PATCH_METADATA, input),
    },
    applyRuntime: applyLayerCatalogRuntime,
  })
  applyLayerCatalogController(catalog)

  // An edit or label move can be held before it reaches the store, then let through or failed.
  const heldUpserts = {
    holding: false,
    waiting: [] as Array<{ readonly go: () => void; readonly fail: (error: Error) => void }>,
    wait(): Promise<void> {
      return this.holding ? new Promise<void>((go, fail) => { this.waiting.push({ go, fail }) }) : Promise.resolve()
    },
  }
  let drawingState = null as unknown as DrawingRuntimeState
  let listed: DrawingRuntimeState['drawings'] | null = null
  const drawings = await startDrawingRuntime({
    drawingStore: {
      listDrawings: (missionId) => missionStore.listDrawings(missionId as never),
      upsertDrawing: async (input) => {
        await heldUpserts.wait()
        return missionStore.upsertDrawing(input as never)
      },
      deleteDrawing: (drawingId) => missionStore.deleteDrawing(drawingId as never),
    },
    saveNewDrawing: (input) => saveNewDrawingShown({ createDrawingShown: (drawing) => invoke(SAVE_NEW_DRAWING, drawing) }, input),
    reportFailure: reportDrawingFailure,
    missionName: () => (useMissionStore.getState().currentMission as { name?: string } | null)?.name ?? null,
    clearFailure: clearDrawingFailure,
    applyRuntime: (runtime) => {
      drawingState = runtime
      // As the catalog bridge does: a changed drawing list refreshes the catalog.
      if (runtime.drawings !== listed && !runtime.loading) {
        listed = runtime.drawings
        void catalog.refreshCatalog({ missionId: runtime.activeMissionId, devices: [], markers: [], drawings: runtime.drawings, helicopters: [], gpxImports: [], measurements: [] }).catch(() => undefined)
      }
    },
  })

  const missionNames = new Map<string, string>()
  const createMission = async (name: string) => {
    const mission = await missionStore.createMission({ name } as never) as { id: string }
    missionNames.set(mission.id, name)
    return mission
  }
  const openMission = async (missionId: string) => {
    useMissionStore.setState({ currentMission: { id: missionId, name: missionNames.get(missionId) } as never })
    await drawings.refreshMission(missionId)
    await settle()
  }
  const drawLine = (name: string) => {
    drawings.setActiveTool('line')
    drawings.appendSketchPoint(-6.3, 53.1)
    drawings.appendSketchPoint(-6.2, 53.2)
    drawings.completeSketch()
    drawings.updateDraft((draft) => ({ ...draft, name }))
  }
  return {
    missionStore, drawings, openMission, drawLine, heldUpserts, createMission,
    state: () => drawingState,
    hold: () => { holding = true },
    /** Delivers everything held, in the order it was sent. */
    release: async () => {
      holding = false
      for (const deliver of waiting.splice(0)) delivery = delivery.then(deliver)
      await settle()
    },
    held: () => waiting.length,
    saved: async (missionId: string) => Object.fromEntries(
      (await missionStore.listLayerCatalogMetadata(missionId as never) as readonly { nodeId: string; isVisible: boolean }[]).map((row) => [row.nodeId, row.isVisible]),
    ),
    names: async (missionId: string) => (await missionStore.listDrawings(missionId as never) as readonly { name: string }[]).map((drawing) => drawing.name).sort(),
    /** What Layers ticks and the map draws, from the catalog the app publishes. */
    shown: () => {
      const root = useLayerCatalogStore.getState().root
      const visibility = useLayerVisibilityStore.getState()
      return {
        linesTicked: root.children.flatMap((group) => group.children).find((layer) => layer.id === LINES)?.isVisible,
        linesDrawn: visibility.groupVisibility.mapTools && visibility.drawingTypeVisibility.line,
        hiddenDrawingIds: [...visibility.hiddenDrawingIds].sort(),
      }
    },
  }
}

describe('saving a new drawing shows its layer, with nothing ordered in the renderer [DON-406]', () => {
  it('a new line saved while Lines is off is drawn, and the lines hidden with the layer stay hidden: store, ticks and map agree', async () => {
    const app = await startApp()
    const mission = await app.missionStore.createMission({ name: 'Hidden Lines' } as never) as { id: string }
    await app.missionStore.upsertDrawing({ id: 'old-line', mission_id: mission.id, type: 'line', name: 'Old line', display_order: 1, geometry_json: LINE_GEOMETRY } as never)
    await app.missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] } as never)
    await app.openMission(mission.id)
    expect(app.shown()).toMatchObject({ linesTicked: false, linesDrawn: false })

    // The tool is armed without any reveal: the save alone must be enough.
    app.drawLine('New line')
    const drawing = await app.drawings.saveDialog()
    await settle()

    expect(drawing).toMatchObject({ name: 'New line' })
    expect(await app.names(mission.id)).toEqual(['New line', 'Old line'])
    expect(await app.saved(mission.id)).toEqual({ [LINES]: true, [item('old-line')]: false })
    expect(app.shown()).toEqual({ linesTicked: true, linesDrawn: true, hiddenDrawingIds: ['old-line'] })
    expect(app.state()).toMatchObject({ dialog: null, saving: false, error: null })
    expect(currentVisibilitySaveError(mission.id)).toBeNull()
  })

  it('a save held on its way to the store while the mission is switched is refused, and the next mission is untouched [DON-406 r5]', async () => {
    // Codex review round 5: a save pressed in mission A made Lines visible in mission B.
    const app = await startApp()
    const missionA = await app.createMission('Mission A')
    await app.openMission(missionA.id)
    app.drawLine('Line for A')
    app.hold()
    const saving = app.drawings.saveDialog()
    saving.catch(() => undefined)
    await settle()
    expect(app.held()).toBe(1)

    // The operator finishes A and starts B, where Lines is off, before the save arrives.
    await app.missionStore.finishMission(missionA.id as never)
    const missionB = await app.missionStore.createMission({ name: 'Mission B' } as never) as { id: string }
    await app.missionStore.patchLayerCatalogMetadata({ missionId: missionB.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] } as never)
    const eventsB = (await app.missionStore.listMissionEvents(missionB.id as never) as readonly unknown[]).length
    const opening = app.openMission(missionB.id)
    await app.release()
    await opening

    // Refused, and said so: never a silent null.
    await expect(saving).rejects.toThrow(/not the mission that is running/u)
    expect(await app.names(missionA.id)).toEqual([])
    expect(await app.names(missionB.id)).toEqual([])
    expect(await app.saved(missionB.id)).toEqual({ [LINES]: false })
    expect(await app.missionStore.listMissionEvents(missionB.id as never)).toHaveLength(eventsB)
    expect(app.shown()).toMatchObject({ linesTicked: false, linesDrawn: false })
    // Nothing from A is reported in B, and B can draw and save.
    expect(app.state()).toMatchObject({ activeMissionId: missionB.id, saving: false, error: null, drawings: [] })
    // The warning names the drawing and the mission it was meant for, and shows although B is now open.
    expect(currentVisibilitySaveError(missionB.id)).toMatch(/^Not saved: "Line for A"\. The new drawing could not be saved \(.*not the mission that is running.*\)\. Nothing was changed\. It was for mission "Mission A", which is no longer open\.$/u)

    app.drawLine('Line for B')
    await app.drawings.saveDialog()
    await settle()
    expect(await app.names(missionB.id)).toEqual(['Line for B'])
    expect(app.shown()).toMatchObject({ linesTicked: true, linesDrawn: true })
  })

  it('a save answered after the mission was switched leaves its drawing in its own mission and changes nothing in the next', async () => {
    const app = await startApp()
    const missionA = await app.missionStore.createMission({ name: 'Mission A' } as never) as { id: string }
    await app.missionStore.patchLayerCatalogMetadata({ missionId: missionA.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] } as never)
    await app.openMission(missionA.id)
    app.drawLine('Line for A')
    const saving = app.drawings.saveDialog()
    // Sent and on its way; the renderer moves to another mission before the answer.
    useMissionStore.setState({ currentMission: { id: 'mission-elsewhere' } as never })
    const leaving = app.drawings.refreshMission(null)
    expect(await saving).toBeNull()
    await leaving
    await settle()

    expect(await app.names(missionA.id)).toEqual(['Line for A'])
    expect(await app.saved(missionA.id)).toEqual({ [LINES]: true })
    expect(app.state()).toMatchObject({ activeMissionId: null, drawings: [], saving: false, error: null })
  })

  it('a hide sent before the save is undone for the layer by the save, in the order the operator acted [DON-406 r5]', async () => {
    // Codex review round 5: a held hide of Lines, then the Line tool and Save:
    // the hide committed, the line saved, and Lines stayed hidden.
    const app = await startApp()
    const mission = await app.missionStore.createMission({ name: 'Hide Then Draw' } as never) as { id: string }
    await app.missionStore.upsertDrawing({ id: 'old-line', mission_id: mission.id, type: 'line', name: 'Old line', display_order: 1, geometry_json: LINE_GEOMETRY } as never)
    await app.openMission(mission.id)
    expect(app.shown()).toMatchObject({ linesTicked: true, linesDrawn: true })

    app.hold()
    const hiding = queueLayerSubtreeVisibility({
      readMissionId: () => useMissionStore.getState().currentMission?.id ?? null,
      readRoot: () => useLayerCatalogStore.getState().root,
      controller: useLayerCatalogStore.getState().controller,
      nodeId: LINES, visible: false, revealAncestors: true,
    })
    await settle()
    // The hide is already on the wire, ahead of anything done next.
    expect(app.held()).toBe(1)
    app.drawLine('New line')
    const saving = app.drawings.saveDialog()
    await settle()
    expect(app.held()).toBe(2)
    await app.release()
    await hiding
    await saving
    await settle()

    expect(await app.names(mission.id)).toEqual(['New line', 'Old line'])
    expect(await app.saved(mission.id)).toMatchObject({ [LINES]: true, [item('old-line')]: false })
    expect(app.shown()).toEqual({ linesTicked: true, linesDrawn: true, hiddenDrawingIds: ['old-line'] })
    expect(useLayerVisibilitySaveStore.getState().pending).toBe(0)
  })

  it('when the store cannot save, nothing is saved, the shape stays in the dialog, Save works again, and the shared note shows', async () => {
    const app = await startApp()
    const mission = await app.missionStore.createMission({ name: 'Failing Save' } as never) as { id: string }
    await app.missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(LINES, MAP_TOOLS_GROUP_NODE_ID, 'layer')] } as never)
    await app.openMission(mission.id)
    const databasePath = path.join(userDataPath!, 'mission-store.sqlite')
    const breakStore = new Database(databasePath)
    breakStore.exec(`CREATE TRIGGER refuse_lines_reveal BEFORE UPDATE ON layer_catalog_entries
      WHEN NEW.node_id = '${LINES}' AND NEW.is_visible = 1 BEGIN SELECT RAISE(ABORT, 'disk unavailable'); END`)
    breakStore.close()

    app.drawLine('New line')
    const failed = await app.drawings.saveDialog().then(() => null, (error: unknown) => error)
    await settle()

    expect(failed).toBeInstanceOf(Error)
    expect(await app.names(mission.id)).toEqual([])
    expect(await app.saved(mission.id)).toEqual({ [LINES]: false })
    expect(app.shown()).toMatchObject({ linesTicked: false, linesDrawn: false })
    expect(app.state().saving).toBe(false)
    expect(app.state().dialog?.draft).toMatchObject({ type: 'line', name: 'New line' })
    expect(app.state().error).toMatch(/^Not saved \(disk unavailable\)\. Your drawing and details are kept; press Save to try again, or Cancel\.$/u)
    expect(currentVisibilitySaveError(mission.id)).toMatch(/^Not saved: "New line"\. The new drawing could not be saved \(disk unavailable\)\. Nothing was changed/u)

    const repairStore = new Database(databasePath)
    repairStore.exec('DROP TRIGGER refuse_lines_reveal')
    repairStore.close()
    await app.drawings.saveDialog()
    await settle()

    expect(await app.names(mission.id)).toEqual(['New line'])
    expect(app.shown()).toMatchObject({ linesTicked: true, linesDrawn: true })
    expect(app.state()).toMatchObject({ dialog: null, saving: false, error: null })
    expect(currentVisibilitySaveError(mission.id)).toBeNull()
  })

  it('with Map Tools off and the catalog still reading, switching tools and saving leaves the new line shown: nothing queued by a tool click can hide it [DON-406 r6]', async () => {
    // Codex review round 6: Map Tools hidden, a catalog read held, Search Area
    // chosen, then Line, then Save. The earlier tool reveals ran after the
    // save and hid the new line. Tools no longer start any reveal.
    const app = await startApp()
    const mission = await app.missionStore.createMission({ name: 'Hidden Map Tools' } as never) as { id: string }
    await app.missionStore.patchLayerCatalogMetadata({ missionId: mission.id, patches: [hide(MAP_TOOLS_GROUP_NODE_ID, 'root:mission-catalog', 'group')] } as never)
    await app.openMission(mission.id)
    expect(app.shown()).toMatchObject({ linesDrawn: false })

    app.hold()
    void useLayerCatalogStore.getState().controller!.forceRefresh()
    await settle()
    expect(app.held()).toBe(1)
    app.drawings.setActiveTool('search_area')
    app.drawLine('New line')
    const saving = app.drawings.saveDialog()
    await settle()
    // Only the read and the save are on the wire.
    expect(app.held()).toBe(2)
    expect(useLayerVisibilitySaveStore.getState().pending).toBe(0)
    await app.release()
    const drawing = await saving
    await settle()

    expect(await app.saved(mission.id)).toMatchObject({ [MAP_TOOLS_GROUP_NODE_ID]: true, 'layer:drawings:search-area': false })
    expect((await app.saved(mission.id))[item((drawing as { id: string }).id)]).not.toBe(false)
    expect((await app.saved(mission.id))[LINES]).not.toBe(false)
    expect(app.shown()).toEqual({ linesTicked: true, linesDrawn: true, hiddenDrawingIds: [] })
  })
})
describe('a reply changes only what its own request asked for [DON-406 r7]', () => {
  const LABEL = { id: 'label-1', type: 'text_label', name: 'Command Post', color: '#FFCC00', display_order: 1,
    geometry_json: JSON.stringify({ type: 'Point', coordinates: [-6.3, 53.1] }),
    metadata_json: JSON.stringify({ kind: 'text_label', text: 'Command Post', fontSize: 14, color: '#FFCC00', rotation: 0, point: [-6.3, 53.1] }) }

  it('a label drag that fails while a new line is being saved leaves that save alone: one line is saved, not two', async () => {
    // Codex review round 7: the drag's failure landed in the area dialog and
    // re-enabled Save while the first save was pending; a second press saved a duplicate.
    const app = await startApp()
    const mission = await app.missionStore.createMission({ name: 'Drag Then Save' } as never) as { id: string }
    await app.missionStore.upsertDrawing({ ...LABEL, mission_id: mission.id } as never)
    await app.openMission(mission.id)

    app.heldUpserts.holding = true
    const dragging = app.drawings.moveTextLabel('label-1', -6.25, 53.15).then(() => 'moved', () => 'failed')
    await settle()
    app.drawLine('Only line')
    app.hold()
    const saving = app.drawings.saveDialog()
    await settle()
    expect(app.state().saving).toBe(true)

    app.heldUpserts.waiting.shift()!.fail(new Error('disk unavailable'))
    expect(await dragging).toBe('failed')
    await settle()
    // The line's dialog is exactly as it was: still saving, no error from the drag.
    expect(app.state().saving).toBe(true)
    expect(app.state().error).toBeNull()
    expect(app.state().dialog?.draft).toMatchObject({ name: 'Only line' })
    // A second press sends nothing.
    expect(await app.drawings.saveDialog()).toBeNull()
    expect(app.held()).toBe(1)

    await app.release()
    await saving
    expect(await app.names(mission.id)).toEqual(['Command Post', 'Only line'])
    expect(app.state()).toMatchObject({ dialog: null, saving: false })
    // The drag's failure is reported where it cannot be mistaken for the line's.
    expect(currentVisibilitySaveError(mission.id)).toMatch(/^Not moved: "Command Post"\. The text label could not be moved \(disk unavailable\)/u)
  })

  it('line A fails after its dialog was closed, line B then saves: the warning that A was not saved stays', async () => {
    // Codex review round 7: B's success cleared the only warning that A was missing.
    const app = await startApp()
    const mission = await app.createMission('A Fails B Saves')
    await app.openMission(mission.id)
    const breakStore = new Database(path.join(userDataPath!, 'mission-store.sqlite'))
    breakStore.exec("CREATE TRIGGER refuse_line_a BEFORE INSERT ON drawings WHEN NEW.name = 'Line A' BEGIN SELECT RAISE(ABORT, 'disk unavailable'); END")
    breakStore.close()

    app.hold()
    app.drawLine('Line A')
    const savingA = app.drawings.saveDialog().then(() => 'saved', () => 'failed')
    app.drawings.closeDialog()
    app.drawLine('Line B')
    const savingB = app.drawings.saveDialog()
    await settle()
    expect(app.held()).toBe(2)
    await app.release()

    expect(await savingA).toBe('failed')
    expect(await savingB).toMatchObject({ name: 'Line B' })
    await settle()
    expect(await app.names(mission.id)).toEqual(['Line B'])
    expect(app.state()).toMatchObject({ dialog: null, saving: false, error: null })
    expect(currentVisibilitySaveError(mission.id)).toMatch(/^Not saved: "Line A"\. The (new drawing|change) could not be saved \(disk unavailable\)/u)
    expect(currentVisibilitySaveError(mission.id)).not.toMatch(/Line B/u)
    // Seen from another mission it is still shown, saying which mission it was for.
    expect(currentVisibilitySaveError('another-mission')).toMatch(/^Not saved: "Line A"\..*It was for mission "A Fails B Saves", which is no longer open\.$/u)
  })

  it('a failed save clears from the warning when the same drawing is saved from its dialog', async () => {
    const app = await startApp()
    const mission = await app.missionStore.createMission({ name: 'Retry Clears' } as never) as { id: string }
    await app.openMission(mission.id)
    const databasePath = path.join(userDataPath!, 'mission-store.sqlite')
    const breakStore = new Database(databasePath)
    breakStore.exec("CREATE TRIGGER refuse_line_a BEFORE INSERT ON drawings WHEN NEW.name = 'Line A' BEGIN SELECT RAISE(ABORT, 'disk unavailable'); END")
    breakStore.close()
    app.drawLine('Line A')
    await app.drawings.saveDialog().catch(() => undefined)
    expect(currentVisibilitySaveError(mission.id)).toMatch(/^Not saved: "Line A"\./u)

    const repairStore = new Database(databasePath)
    repairStore.exec('DROP TRIGGER refuse_line_a')
    repairStore.close()
    await app.drawings.saveDialog()
    expect(await app.names(mission.id)).toEqual(['Line A'])
    expect(currentVisibilitySaveError(mission.id)).toBeNull()
  })

  it('a label moved and then edited before the move is answered keeps both: the new text at the new place [DON-406 r8]', async () => {
    // Codex review round 8: the editor kept the point it copied before the
    // move, and a text-only save put the label back where it had been.
    const app = await startApp()
    const mission = await app.createMission('Move Then Edit')
    await app.missionStore.upsertDrawing({ ...LABEL, mission_id: mission.id } as never)
    await app.openMission(mission.id)
    const stored = async () => {
      const [label] = await app.missionStore.listDrawings(mission.id as never) as readonly { geometry_json: string; metadata_json: string }[]
      return { point: JSON.parse(label.geometry_json).coordinates, text: JSON.parse(label.metadata_json).text }
    }

    app.heldUpserts.holding = true
    const moving = app.drawings.moveTextLabel('label-1', -6.25, 53.15)
    await settle()
    app.drawings.beginEdit('label-1')
    // Until the move is answered the editor holds still: nothing can be typed or saved from the old place.
    expect(app.state().saving).toBe(true)
    app.drawings.updateDraft((draft) => ({ ...draft, text: 'typed too early' } as never))
    expect(await app.drawings.saveDialog()).toBeNull()
    expect(app.heldUpserts.waiting).toHaveLength(1)

    app.heldUpserts.holding = false
    app.heldUpserts.waiting.shift()!.go()
    await moving
    await settle()
    expect(app.state().saving).toBe(false)
    app.drawings.updateDraft((draft) => ({ ...draft, text: 'Forward Command' } as never))
    await app.drawings.saveDialog()

    expect(await stored()).toEqual({ point: [-6.25, 53.15], text: 'Forward Command' })
  })

  it.each([
    { order: 'the first move saves and the second fails', failing: 1, expected: [-6.25, 53.15] },
    { order: 'the first move fails and the second saves', failing: 0, expected: [-6.2, 53.2] },
  ])('a label dragged twice before either move is answered, then edited: when $order, the new text is saved at the place the store holds [DON-406 r9]', async ({ failing, expected }) => {
    // Codex review round 9: with the first move saved and the second failed,
    // the editor unlocked holding the point it copied before either drag, and
    // a text-only save wrote that old point back.
    const app = await startApp()
    const mission = await app.createMission('Two Drags')
    await app.missionStore.upsertDrawing({ ...LABEL, mission_id: mission.id } as never)
    await app.openMission(mission.id)
    const stored = async () => {
      const [label] = await app.missionStore.listDrawings(mission.id as never) as readonly { geometry_json: string; metadata_json: string }[]
      return { point: JSON.parse(label.geometry_json).coordinates, text: JSON.parse(label.metadata_json).text }
    }

    app.heldUpserts.holding = true
    const moves = [
      app.drawings.moveTextLabel('label-1', -6.25, 53.15),
      app.drawings.moveTextLabel('label-1', -6.2, 53.2),
    ].map((move) => move.then(() => 'moved', () => 'failed'))
    await settle()
    app.drawings.beginEdit('label-1')
    expect(app.state().saving).toBe(true)

    // Answered in the order sent; the editor stays held until both are.
    app.heldUpserts.holding = false
    const [first, second] = app.heldUpserts.waiting.splice(0)
    if (failing === 0) first.fail(new Error('disk unavailable'))
    else first.go()
    await moves[0]
    await settle()
    expect(app.state().saving).toBe(true)
    expect(await app.drawings.saveDialog()).toBeNull()
    if (failing === 1) second.fail(new Error('disk unavailable'))
    else second.go()
    await moves[1]
    await settle()
    expect(app.state().saving).toBe(false)
    expect((await stored()).point).toEqual(expected)

    app.drawings.updateDraft((draft) => ({ ...draft, text: 'Forward Command' } as never))
    await app.drawings.saveDialog()
    expect(await stored()).toEqual({ point: expected, text: 'Forward Command' })
  })
})
