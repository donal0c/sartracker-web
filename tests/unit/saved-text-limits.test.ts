// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { TextEncoder as NodeTextEncoder } from 'node:util'

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DrawingDialog } from '../../src/components/drawing-dialog'
import { MarkerDialog } from '../../src/components/marker-dialog'
import { SearchOperationsTab } from '../../src/components/mission-evidence-replay-tabs'
import { buildDrawingInput } from '../../src/features/drawings/drawing-builders'
import { buildMovedTextLabelDrawingInput } from '../../src/features/drawings/drawing-persistence/text-label-drawing-persistence'
import { useDrawingStore } from '../../src/features/drawings/drawing-store'
import type { SearchAreaDrawingDraft, TextLabelDrawingDraft } from '../../src/features/drawings/drawing-types'
import { useReviewFailureStore } from '../../src/features/mission-review/review-failure-store'
import { buildMarkerSaveInput, createMarkerDraftAtCoordinate } from '../../src/features/markers/marker-draft'
import { useMarkerStore } from '../../src/features/markers/marker-store'
import { describeSavedTextOverLimit, SAVED_NAME_LIMIT, SAVED_NOTES_LIMIT } from '../../src/lib/saved-text-limit'
import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'

const FADA_AT_LIMIT = 'á'.repeat(60)
const FADA_OVER_LIMIT = 'á'.repeat(61)
const TOO_LONG = /too long to save.*122 of 120.*accented letters/i

type Bridge = Readonly<Record<string, (input: unknown) => Promise<unknown>>>
type Store = {
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
  readonly createMission: (input: { readonly name: string; readonly start_time?: string }) => Promise<{ readonly id: string }>
  readonly upsertDrawing: (input: unknown) => Promise<Drawing>
  readonly upsertMarker: (input: unknown) => Promise<{ readonly name: string }>
} & Readonly<Record<
  'createOuting' | 'upsertSearchArea' | 'upsertSearchAssignment' | 'upsertSearchPass' | 'upsertGpxImport' | 'assignGpxImportToOuting',
  (input: unknown) => Promise<Readonly<Record<string, unknown>>>
>>

const nodeRequire = createRequire(import.meta.url)

/** A time some minutes ago. */
function at(minutesAgo: number): string {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString()
}

/** Runs the real preload with its IPC calls answered by the given real store methods. */
function createBridge(store: Store): Bridge {
  let bridge: { readonly missionStore: Bridge } | undefined
  const invoke = vi.fn(async (channel: string, input: unknown) => {
    if (channel.endsWith(':upsert-drawing')) return await store.upsertDrawing(input)
    if (channel.endsWith(':upsert-marker')) return await store.upsertMarker(input)
    if (channel.endsWith(':upsert-search-assignment')) return await store.upsertSearchAssignment(input)
    if (channel.endsWith(':upsert-search-pass')) return await store.upsertSearchPass(input)
    if (channel.endsWith(':assign-gpx-import-to-outing')) return await store.assignGpxImportToOuting(input)
    return undefined
  })
  runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
    process: { platform: 'linux' },
    TextEncoder: NodeTextEncoder,
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: never) => { bridge = value } },
      ipcRenderer: { invoke, sendSync: () => ({ ok: true }), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
    }),
    window: { addEventListener: vi.fn() },
  })
  return bridge!.missionStore
}

function textLabel(text: string): TextLabelDrawingDraft {
  return { id: null, type: 'text_label', text, fontSize: '12', color: '#FAFAF9', rotation: '0', point: [-9.7, 52] }
}

function searchArea(name: string, description = ''): SearchAreaDrawingDraft {
  return {
    id: null, type: 'search_area', name, description, points: [[-9.7, 52], [-9.69, 52], [-9.69, 52.01]],
    team: '', status: 'Planned', poaPercent: '', labelFontSize: '12', fillColor: '#F59E0B', showLabel: true,
    terrain: '', notes: '',
  }
}

describe('form text limits agree with the save step [DON-478]', () => {
  let userDataPath: string
  let store: Store
  let bridge: Bridge
  let missionId: string

  beforeEach(async () => {
    userDataPath = await mkdtemp(join(tmpdir(), 'sar-text-limits-'))
    store = (nodeRequire('../../electron/mission-store.cjs') as {
      readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => Store
    }).createElectronMissionStore({ userDataPath })
    missionId = (await store.createMission({ name: 'Synthetic text limits', start_time: at(120) })).id
    bridge = createBridge(store)
  })

  afterEach(async () => {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  it.each(['a'.repeat(120), FADA_AT_LIMIT])('saves a map label that exactly fills the limit (%#)', async (text) => {
    const saved = await bridge.upsertDrawing!(buildDrawingInput({ missionId, displayOrder: 1, draft: textLabel(text) })) as Drawing
    expect(saved.label).toBe(text)
  })

  it.each(['a'.repeat(121), FADA_OVER_LIMIT])('explains a map label the save step would refuse (%#)', async (text) => {
    // The save step's own answer, which gives the operator no limit.
    const accepted = buildDrawingInput({ missionId, displayOrder: 1, draft: textLabel('Label') })
    await expect(bridge.upsertDrawing!({ ...accepted, name: text, label: text })).rejects.toThrow('Drawing name is invalid.')

    expect(() => buildDrawingInput({ missionId, displayOrder: 1, draft: textLabel(text) }))
      .toThrow(/Label text is too long to save.*of 120/)
  })

  it('explains an over-limit drawing name and description', () => {
    const build = (draft: SearchAreaDrawingDraft) => () => buildDrawingInput({ missionId, displayOrder: 1, draft })
    expect(build(searchArea(FADA_AT_LIMIT, 'é'.repeat(1_000)))).not.toThrow()
    expect(build(searchArea(FADA_OVER_LIMIT))).toThrow(TOO_LONG)
    expect(build(searchArea('Area', 'é'.repeat(1_001)))).toThrow(/Description is too long to save.*2,002 of 2,000/)
  })

  it('explains why an older over-long label cannot be moved, without shortening it', async () => {
    const saved = await bridge.upsertDrawing!(buildDrawingInput({ missionId, displayOrder: 1, draft: textLabel('Label') })) as Drawing
    const older = { ...saved, name: FADA_OVER_LIMIT, label: FADA_OVER_LIMIT,
      metadata_json: JSON.stringify({ ...JSON.parse(saved.metadata_json!), text: FADA_OVER_LIMIT }) }
    expect(() => buildMovedTextLabelDrawingInput(older, -9.6, 52)).toThrow(TOO_LONG)
  })

  it('saves a marker name at the limit and explains one over it', async () => {
    const draft = { ...createMarkerDraftAtCoordinate(52, -9.7), type: 'clue' as const, name: FADA_AT_LIMIT }
    const saved = await bridge.upsertMarker!(buildMarkerSaveInput({ missionId, displayOrder: 1, draft })) as { readonly name: string }
    expect(saved.name).toBe(FADA_AT_LIMIT)
    expect(() => buildMarkerSaveInput({ missionId, displayOrder: 1, draft: { ...draft, name: FADA_OVER_LIMIT } })).toThrow(TOO_LONG)
    expect(() => buildMarkerSaveInput({ missionId, displayOrder: 1, draft: { ...draft, foundBy: FADA_OVER_LIMIT } })).toThrow(TOO_LONG)
    // A finder hidden by another marker type is not saved, so it must not block Save unseen.
    expect(() => buildMarkerSaveInput({
      missionId, displayOrder: 1, draft: { ...draft, type: 'hazard', foundBy: FADA_OVER_LIMIT },
    })).not.toThrow()
  })

  it('agrees with the save step for search assignments, passes and GPX outings', async () => {
    const outing = await store.createOuting({ mission_id: missionId, label: 'Outing', started_at: at(90) })
    const area = await store.upsertSearchArea({
      mission_id: missionId, name: 'Area', status: 'active', geometry_json: '{"type":"Polygon","coordinates":[]}', updated_by: 'Coordinator',
    })
    const notes = 'é'.repeat(1_000)
    const over = 'é'.repeat(1_001)
    expect(describeSavedTextOverLimit('Name', FADA_AT_LIMIT, SAVED_NAME_LIMIT)).toBeNull()
    expect(describeSavedTextOverLimit('Name', FADA_OVER_LIMIT, SAVED_NAME_LIMIT)).toMatch(TOO_LONG)
    expect(describeSavedTextOverLimit('Notes', notes, SAVED_NOTES_LIMIT)).toBeNull()
    expect(describeSavedTextOverLimit('Notes', over, SAVED_NOTES_LIMIT)).toMatch(/2,002 of 2,000/)

    const assignment = {
      mission_id: missionId, search_area_id: area.id, outing_id: outing.id,
      team_id: FADA_AT_LIMIT, notes, updated_by: FADA_AT_LIMIT, participant_ids: [],
    }
    const savedAssignment = await bridge.upsertSearchAssignment!(assignment) as Readonly<Record<string, unknown>>
    expect(savedAssignment).toMatchObject({ team_id: FADA_AT_LIMIT, notes, updated_by: FADA_AT_LIMIT })
    for (const change of [{ team_id: FADA_OVER_LIMIT }, { updated_by: FADA_OVER_LIMIT }, { notes: over }]) {
      await expect(bridge.upsertSearchAssignment!({ ...assignment, ...change })).rejects.toThrow('is invalid')
    }

    const pass = {
      mission_id: missionId, search_area_id: area.id, assignment_id: savedAssignment.id, started_at: at(60), ended_at: at(30),
      outcome: 'partial', notes, coordinator_name: FADA_AT_LIMIT, participant_ids: [], clue_ids: [], track_evidence_ids: [],
    }
    expect(await bridge.upsertSearchPass!(pass)).toMatchObject({ notes, coordinator_name: FADA_AT_LIMIT })
    for (const change of [{ coordinator_name: FADA_OVER_LIMIT }, { notes: over }]) {
      await expect(bridge.upsertSearchPass!({ ...pass, ...change })).rejects.toThrow('is invalid')
    }

    const bytes = Buffer.from('<gpx>synthetic</gpx>')
    const imported = await store.upsertGpxImport({
      mission_id: missionId, source_path: '/field/route.gpx', file_name: 'route.gpx', display_name: 'Route',
      geometry_json: '{"type":"MultiLineString","coordinates":[[[-9.7,52],[-9.71,52.01]]]}', metadata_json: '{}',
      content_sha256: createHash('sha256').update(bytes).digest('hex'), source_bytes_base64: bytes.toString('base64'),
      timing_class: 'undated', rejections: [], points: [[52, -9.7], [52.01, -9.71]].map(([lat, lon], index) => ({
        segment_index: 0, point_index: index, track_name: 'Route', lat, lon, elevation: null, timestamp: null,
      })),
    })
    const assign = {
      import_id: imported.id, outing_id: outing.id, expected_source_path: imported.source_path,
      expected_revision_sequence: imported.revision_sequence,
    }
    await expect(bridge.assignGpxImportToOuting!({ ...assign, assigned_by: FADA_OVER_LIMIT })).rejects.toThrow('is invalid')
    expect(await bridge.assignGpxImportToOuting!({ ...assign, assigned_by: FADA_AT_LIMIT })).toMatchObject({ outing_id: outing.id })
  })
})

describe('forms show the limit while typing [DON-478]', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    useDrawingStore.setState({ dialog: null, controller: null })
    useMarkerStore.setState({ dialog: null, controller: null })
    useReviewFailureStore.setState({ failures: [] })
  })

  it('shows it beside a map label and never cuts pasted text to fit', () => {
    useDrawingStore.setState({
      controller: { updateDraft: vi.fn() } as never, dialog: { mode: 'create', draft: textLabel(FADA_OVER_LIMIT) }, saving: false, error: null,
    })
    act(() => root.render(createElement(DrawingDialog)))
    const input = find<HTMLTextAreaElement>('drawing-text-label-text-input')
    // A typing cap makes the browser drop the end of a long paste without a word.
    expect(input.hasAttribute('maxlength')).toBe(false)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.closest('label')?.textContent).toMatch(TOO_LONG)
  })

  it('shows it beside a marker name', () => {
    const draft = { ...createMarkerDraftAtCoordinate(52, -9.7), name: FADA_OVER_LIMIT }
    useMarkerStore.setState({
      controller: { updateDraft: vi.fn() } as never,
      dialog: { mode: 'create', draft, baselineDraft: draft, sessionId: 1, pendingTreatmentUpdate: '' } as never,
      saving: false, error: null,
    })
    act(() => root.render(createElement(MarkerDialog)))
    expect(find('marker-name-input').closest('label')?.textContent).toMatch(TOO_LONG)
  })

  it('names the search-operation field that is too long, sends nothing and keeps the entry for recovery', async () => {
    const recordSearchAssignment = vi.fn().mockResolvedValue(undefined)
    const recordSearchPass = vi.fn().mockResolvedValue(undefined)
    const page = { visibleCount: 1, totalCount: 1, pageNumber: 1, hasMore: false, loading: false, error: null, search: '' }
    act(() => root.render(createElement(SearchOperationsTab, {
      controller: { recordSearchAssignment, recordSearchPass }, mission: { id: 'mission-1', name: 'Mission One' },
      readOnly: false, hideMutationControls: false, reviewBusy: false, writeBlocked: false,
      operations: {
        areas: [{ id: 'area-1', name: 'Area Alpha', version_sequence: 1 }],
        outings: [{ id: 'outing-1', label: 'Outing 1', started_at: '2026-08-27T08:00:00.000Z' }],
        assignments: [{ id: 'assignment-1', search_area_id: 'area-1', outing_id: 'outing-1', team_id: 'Team 1' }], passes: [], pages: { areas: page, outings: page, assignments: page, passes: page },
      },
    } as never)))
    enter('search-operation-area', 'area-1')
    enter('search-operation-outing', 'outing-1')
    enter('search-operation-coordinator', 'Áine')
    enter('search-assignment-team', FADA_OVER_LIMIT)
    expect(host.textContent).toMatch(/Team \/ group is too long to save.*122 of 120/)
    await act(async () => { find('search-assignment-record').click() })
    expect(recordSearchAssignment).not.toHaveBeenCalled()
    expect(find('search-operation-error').textContent).toMatch(TOO_LONG)
    // Kept outside the form, so closing Review or changing mission does not lose what was entered.
    expect(useReviewFailureStore.getState().failures).toEqual([expect.objectContaining({
      kind: 'assignment', missionName: 'Mission One', reason: expect.stringMatching(TOO_LONG),
      details: expect.arrayContaining([`Team: ${FADA_OVER_LIMIT}`, 'Coordinator: Áine']),
    })])

    enter('search-assignment-team', FADA_AT_LIMIT)
    await act(async () => { find('search-assignment-record').click() })
    expect(recordSearchAssignment).toHaveBeenCalledWith(expect.objectContaining({ teamId: FADA_AT_LIMIT }))

    enter('search-pass-assignment', 'assignment-1')
    enter('search-pass-start', '2026-08-27T10:00')
    enter('search-pass-end', '2026-08-27T11:00')
    enter('search-pass-notes', 'é'.repeat(1_001))
    await act(async () => { find('search-pass-record').click() })
    expect(recordSearchPass).not.toHaveBeenCalled()
    expect(find('search-operation-error').textContent).toMatch(/Pass notes is too long to save.*2,002 of 2,000/)
    expect(useReviewFailureStore.getState().failures[0]).toMatchObject({
      kind: 'pass', missionName: 'Mission One', reason: expect.stringMatching(/2,002 of 2,000/),
      details: expect.arrayContaining(['Team: Team 1', `Notes: ${'é'.repeat(1_001)}`]),
    })
    // Notes are trimmed before they are sent, so a trailing space does not count.
    enter('search-pass-notes', `${'é'.repeat(1_000)} `)
    await act(async () => { find('search-pass-record').click() })
    expect(recordSearchPass).toHaveBeenCalledWith(expect.objectContaining({ notes: 'é'.repeat(1_000) }))
  })

  function find<T extends HTMLElement = HTMLElement>(testId: string): T {
    return host.querySelector(`[data-testid="${testId}"]`) as T
  }

  /** Types into an input, or chooses a select option, as React sees it. */
  function enter(testId: string, value: string): void {
    const field = find<HTMLInputElement | HTMLSelectElement>(testId)
    act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field) as object, 'value')!.set!.call(field, value)
      field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
    })
  }
})
