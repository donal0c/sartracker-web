import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DrawingRuntimeState } from '../../src/features/drawings/drawing-store'
import { startDrawingRuntime, type DrawingRuntimeController } from '../../src/features/drawings/start-drawing-runtime'
import type { Drawing, UpsertDrawingInput } from '../../src/infrastructure/mission-store/tauri-mission-store'

/**
 * What the operator enters is what is saved [DON-490], and a map missing its
 * saved drawings keeps saying so until they load [DON-493]. The real drawing
 * runtime over the real SQLite store.
 */

type Store = {
  readonly close: () => void
  readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
  readonly upsertDrawing: (input: UpsertDrawingInput) => Promise<Drawing>
  readonly createDrawingShown: (input: UpsertDrawingInput) => Promise<{ readonly drawing: Drawing }>
  readonly listDrawings: (missionId: string) => Promise<readonly Drawing[]>
  readonly deleteDrawing: (drawingId: string) => Promise<boolean>
  readonly listMissionEvents: (missionId: string) => Promise<readonly { readonly event_type: string }[]>
}
const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => Store
}

const RING = [[-9.744, 51.999], [-9.734, 51.999], [-9.734, 52.009]] as const
const LINE_GEOMETRY = '{"type":"LineString","coordinates":[[-6.3,53.1],[-6.2,53.2]]}'

let userDataPath = ''
let store: Store
let missionId = ''
let state: DrawingRuntimeState
let runtime: DrawingRuntimeController
const listDrawings = vi.fn<(id: string) => Promise<readonly Drawing[]>>()

beforeEach(async () => {
  userDataPath = await mkdtemp(path.join(tmpdir(), 'sartracker-drawing-entry-'))
  store = createElectronMissionStore({ userDataPath })
  missionId = (await store.createMission({ name: 'Entry' })).id
  listDrawings.mockReset().mockImplementation((id) => store.listDrawings(id))
  runtime = await startDrawingRuntime({
    drawingStore: { listDrawings, upsertDrawing: store.upsertDrawing, deleteDrawing: store.deleteDrawing } as never,
    saveNewDrawing: async (input) => (await store.createDrawingShown(input)).drawing,
    applyRuntime: (next) => { state = next },
  })
})

afterEach(async () => {
  store.close()
  await rm(userDataPath, { recursive: true, force: true })
})

/** Draws a search area and leaves its form open with this probability typed in. */
function drawArea(poaPercent: string, name = 'Area Alpha'): void {
  runtime.setActiveTool('search_area')
  for (const [lon, lat] of RING) runtime.appendSketchPoint(lon, lat)
  runtime.completeSketch()
  runtime.updateDraft((draft) => ({ ...draft, name, poaPercent }) as typeof draft)
}
/** Reopens the only saved drawing from the store and returns what its form shows. */
async function reopen(): Promise<string | undefined> {
  await runtime.refreshMission(missionId)
  runtime.beginEdit(state.drawings[0]!.id)
  const draft = state.dialog?.draft
  return draft?.type === 'search_area' ? draft.poaPercent : undefined
}
const storedMetadata = async () => JSON.parse((await store.listDrawings(missionId))[0]!.metadata_json ?? '{}') as Record<string, unknown>

describe('search area probability is saved as entered [DON-490]', () => {
  it.each([
    ['80%', 80], [' 80 % ', 80], ['35', 35], ['12.5%', 12.5], ['.5', 0.5], ['0', 0], ['0%', 0], ['100', 100], ['', null], ['  ', null],
  ])('saves %j as %j and shows it on reopening', async (typed, stored) => {
    await runtime.refreshMission(missionId)
    drawArea(typed)
    await runtime.saveDialog()
    expect((await storedMetadata()).poaPercent).toBe(stored)
    expect(await reopen()).toBe(stored === null ? '' : String(stored))
  })

  it.each([
    ['-20', 'between 0 and 100'], ['450', 'between 0 and 100'], ['100.1%', 'between 0 and 100'], ['-1%', 'between 0 and 100'],
    ['high', 'must be a number'], ['%', 'must be a number'], ['80%%', 'must be a number'], ['12,5', 'must be a number'],
    ['0x10', 'must be a number'], ['NaN', 'must be a number'],
  ])('refuses %j in plain words, saves nothing and keeps the form open', async (typed, words) => {
    await runtime.refreshMission(missionId)
    drawArea(typed)
    expect(await runtime.saveDialog()).toBeNull()
    expect(state.error).toContain(words)
    expect(state.dialog?.draft).toMatchObject({ poaPercent: typed })
    expect(await store.listDrawings(missionId)).toEqual([])
  })

  it('a refused edit keeps the saved value; clearing the field removes it', async () => {
    await runtime.refreshMission(missionId)
    drawArea('60')
    await runtime.saveDialog()
    await reopen()
    runtime.updateDraft((draft) => ({ ...draft, poaPercent: '450' }) as typeof draft)
    expect(await runtime.saveDialog()).toBeNull()
    expect((await storedMetadata()).poaPercent).toBe(60)
    runtime.updateDraft((draft) => ({ ...draft, poaPercent: '' }) as typeof draft)
    await runtime.saveDialog()
    expect((await storedMetadata()).poaPercent).toBeNull()
  })

  it.each([450, -20, null])('an older area already holding %j still opens and takes other edits, leaving that value alone', async (old) => {
    await runtime.refreshMission(missionId)
    drawArea('60')
    const saved = await runtime.saveDialog()
    const metadata_json = JSON.stringify({ ...await storedMetadata(), poaPercent: old })
    await store.upsertDrawing({ ...saved!, temporary_measure: null, metadata_json })
    const before = await storedMetadata()

    expect(await reopen()).toBe(old === null ? '' : String(old))
    runtime.updateDraft((draft) => ({ ...draft, name: 'Renamed' }) as typeof draft)
    expect(await runtime.saveDialog()).toMatchObject({ name: 'Renamed' })
    expect(await storedMetadata()).toEqual(before)
  })
})

describe('the warning that saved drawings did not load [DON-493]', () => {
  beforeEach(async () => {
    await store.upsertDrawing({ id: 'saved-line', mission_id: missionId, type: 'line', name: 'Saved line', display_order: 4, geometry_json: LINE_GEOMETRY } as never)
    listDrawings.mockRejectedValueOnce(new Error('disk read failed'))
    await expect(runtime.refreshMission(missionId)).rejects.toThrow('disk read failed')
  })

  it('stays through choosing, using and cancelling map tools, and is not shown as a tool error', () => {
    const still = () => expect(state).toMatchObject({ loadError: 'disk read failed', error: null, drawings: [] })
    still()
    runtime.setActiveTool('line'); still()
    runtime.appendSketchPoint(-6.3, 53.1); still()
    runtime.cancelActiveTool(); still()
    runtime.beginDialogAtPoint('text_label', -6.3, 53.1); still()
    runtime.closeDialog(); still()
  })

  it('Retry loads the drawings, clears the warning and keeps a half-drawn shape', async () => {
    runtime.setActiveTool('line')
    runtime.appendSketchPoint(-6.3, 53.1)
    await runtime.retryLoad()
    expect(state).toMatchObject({ loadError: null, loading: false, activeTool: 'line', sketch: { points: [[-6.3, 53.1]] } })
    expect(state.drawings.map((drawing) => drawing.id)).toEqual(['saved-line'])
  })

  it('a failed Retry keeps the warning, and only one Retry runs at a time', async () => {
    listDrawings.mockClear().mockRejectedValueOnce(new Error('still failing'))
    const first = runtime.retryLoad()
    expect(state).toMatchObject({ loading: true, loadError: 'disk read failed' })
    await runtime.retryLoad()
    await expect(first).rejects.toThrow('still failing')
    expect(listDrawings).toHaveBeenCalledTimes(1)
    expect(state).toMatchObject({ loading: false, loadError: 'still failing' })
  })

  it('a Retry answered after the mission changed touches nothing', async () => {
    let answer: (drawings: readonly Drawing[]) => void = () => undefined
    listDrawings.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve })).mockResolvedValueOnce([])
    const retry = runtime.retryLoad()
    await runtime.refreshMission('other-mission')
    answer(await store.listDrawings(missionId))
    await retry
    expect(state).toMatchObject({ activeMissionId: 'other-mission', drawings: [], loadError: null })
  })

  it('a drawing made while the others are missing is saved after them, stays through a failed Retry, and does not clear the warning', async () => {
    drawArea('50')
    const drawn = await runtime.saveDialog()
    expect(drawn?.display_order).toBe(5)
    expect(state.loadError).toBe('disk read failed')
    listDrawings.mockRejectedValueOnce(new Error('still failing'))
    await expect(runtime.retryLoad()).rejects.toThrow('still failing')
    expect(state.drawings.map((drawing) => drawing.name)).toEqual(['Area Alpha'])
    await runtime.retryLoad()
    expect(state.drawings.map((drawing) => drawing.name)).toEqual(['Saved line', 'Area Alpha'])
  })

  it('leaving the mission clears the warning', async () => {
    await runtime.refreshMission(null)
    expect(state.loadError).toBeNull()
  })
})
