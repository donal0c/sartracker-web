// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildMarkerSaveInput,
  createMarkerDraftAtCoordinate,
  type MarkerDraft,
} from '../../src/features/markers/marker-draft'
import {
  startMarkerRuntime,
  type MarkerRuntimeController,
} from '../../src/features/markers/start-marker-runtime'
import type { Marker, UpsertMarkerInput } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => {
    readonly prepareClose: () => Promise<void>
    readonly close: () => void
    readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
    readonly listMarkers: (missionId: string) => Promise<readonly Marker[]>
    readonly upsertMarker: (input: UpsertMarkerInput) => Promise<Marker>
    readonly deleteMarker: (markerId: string) => Promise<boolean>
  }
}

const TREATMENT = '[2026-06-02 10:00] Alpha: Blanket applied\n\n[2026-06-02 10:15] Bravo: Warm drink given'

describe('marker type switched by mistake and back, through the real mission store [audit B11]', () => {
  let userDataPath: string
  let store: ReturnType<typeof createElectronMissionStore>
  let missionId: string
  let controller: MarkerRuntimeController

  beforeEach(async () => {
    userDataPath = await mkdtemp(join(tmpdir(), 'sar-marker-type-switch-'))
    store = createElectronMissionStore({ userDataPath })
    missionId = (await store.createMission({ name: 'Synthetic type switch' })).id
    controller = await startMarkerRuntime({
      markerStore: store,
      attachmentStore: { ingest: vi.fn() },
      applyRuntime: vi.fn(),
    })
  })

  afterEach(async () => {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  it('keeps a Critical hazard Critical', async () => {
    const saved = await openSaved('hazard', { hazardType: 'Cliff', severity: 'Critical' })

    controller.changeDraftType('clue')
    controller.changeDraftType('hazard')
    await controller.saveDraft()

    expect(await store.listMarkers(missionId)).toEqual([expect.objectContaining({
      id: saved.id, type: 'hazard', hazard_type: 'Cliff', severity: 'Critical',
    })])
  })

  it('keeps the casualty treatment log, status, priority, finder and star size', async () => {
    const saved = await openSaved('casualty', {
      condition: 'Medical Emergency',
      evacuationPriority: 'Urgent',
      foundBy: 'Alpha',
      treatment: TREATMENT,
      labelSize: '24',
    })

    controller.changeDraftType('clue')
    controller.changeDraftType('hazard')
    controller.changeDraftType('casualty')
    await controller.saveDraft()

    expect(await store.listMarkers(missionId)).toEqual([expect.objectContaining({
      id: saved.id,
      type: 'casualty',
      condition: 'Medical Emergency',
      evacuation_priority: 'Urgent',
      found_by: 'Alpha',
      treatment: TREATMENT,
      label_size: 24,
    })])
  })

  it('still stores only the chosen type\'s fields after a deliberate type change', async () => {
    await openSaved('casualty', {
      condition: 'Medical Emergency', evacuationPriority: 'Urgent', foundBy: 'Alpha', treatment: TREATMENT,
      labelSize: '24',
    })

    controller.changeDraftType('hazard')
    await controller.saveDraft()

    expect(await store.listMarkers(missionId)).toEqual([expect.objectContaining({
      type: 'hazard', severity: 'Medium', label_size: 12,
      condition: null, evacuation_priority: null, treatment: null, found_by: null,
    })])
  })

  /** Persists a marker through the store, then opens it for editing in the runtime. */
  async function openSaved(type: MarkerDraft['type'], patch: Partial<MarkerDraft>): Promise<Marker> {
    const saved = await store.upsertMarker(buildMarkerSaveInput({
      missionId,
      displayOrder: 1,
      draft: { ...createMarkerDraftAtCoordinate(52.0599, -9.5045, type), name: 'Training', ...patch },
    }))
    await controller.refreshMission(missionId)
    controller.beginEdit(saved.id)
    return saved
  }
})
