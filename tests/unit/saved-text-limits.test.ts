// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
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
import { buildMarkerSaveInput, createMarkerDraftAtCoordinate } from '../../src/features/markers/marker-draft'
import { useMarkerStore } from '../../src/features/markers/marker-store'
import type { Drawing } from '../../src/infrastructure/mission-store/tauri-mission-store'

const FADA_AT_LIMIT = 'á'.repeat(60)
const FADA_OVER_LIMIT = 'á'.repeat(61)
const TOO_LONG = /too long to save.*122 of 120.*accented letters/i

type Bridge = Readonly<Record<string, (input: unknown) => Promise<unknown>>>
type Store = {
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
  readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
  readonly upsertDrawing: (input: unknown) => Promise<Drawing>
  readonly upsertMarker: (input: unknown) => Promise<{ readonly name: string }>
}

const nodeRequire = createRequire(import.meta.url)

/** Runs the real preload with its IPC calls answered by the given real store methods. */
function createBridge(store: Store): Bridge {
  let bridge: { readonly missionStore: Bridge } | undefined
  const invoke = vi.fn(async (channel: string, input: unknown) => {
    if (channel.endsWith(':upsert-drawing')) return await store.upsertDrawing(input)
    if (channel.endsWith(':upsert-marker')) return await store.upsertMarker(input)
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
    missionId = (await store.createMission({ name: 'Synthetic text limits' })).id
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
  })

  it('shows it beside a map label and allows no more than 120 characters', () => {
    useDrawingStore.setState({
      controller: { updateDraft: vi.fn() } as never, dialog: { mode: 'create', draft: textLabel(FADA_OVER_LIMIT) }, saving: false, error: null,
    })
    act(() => root.render(createElement(DrawingDialog)))
    const input = find<HTMLTextAreaElement>('drawing-text-label-text-input')
    expect(input.maxLength).toBe(120)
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

  it('names the search-operation field that is too long and sends nothing', async () => {
    const recordSearchAssignment = vi.fn().mockResolvedValue(undefined)
    const page = { visibleCount: 1, totalCount: 1, pageNumber: 1, hasMore: false, loading: false, error: null, search: '' }
    act(() => root.render(createElement(SearchOperationsTab, {
      controller: { recordSearchAssignment }, mission: { id: 'mission-1', name: 'Mission One' },
      readOnly: false, hideMutationControls: false, reviewBusy: false, writeBlocked: false,
      operations: {
        areas: [{ id: 'area-1', name: 'Area Alpha', version_sequence: 1 }],
        outings: [{ id: 'outing-1', label: 'Outing 1', started_at: '2026-08-27T08:00:00.000Z' }],
        assignments: [], passes: [], pages: { areas: page, outings: page, assignments: page, passes: page },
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

    enter('search-assignment-team', FADA_AT_LIMIT)
    await act(async () => { find('search-assignment-record').click() })
    expect(recordSearchAssignment).toHaveBeenCalledWith(expect.objectContaining({ teamId: FADA_AT_LIMIT }))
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
