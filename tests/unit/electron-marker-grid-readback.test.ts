// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  buildMarkerSaveInput,
  createMarkerDraftAtCoordinate,
  createMarkerDraftFromIrishGridReference,
  createMarkerDraftFromMarker,
} from '../../src/features/markers/marker-draft'
import type { Marker, UpsertMarkerInput } from '../../src/infrastructure/mission-store/tauri-mission-store'
import { tm65ToWgs84 } from '../../src/lib/coordinates'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3') as new (path: string) => {
  readonly exec: (sql: string) => void
  readonly close: () => void
}
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => {
    readonly prepareClose: () => Promise<void>
    readonly close: () => void
    readonly createMission: (input: { readonly name: string }) => Promise<{ readonly id: string }>
    readonly listMarkers: (missionId: string) => Promise<readonly Marker[]>
    readonly upsertMarker: (input: UpsertMarkerInput) => Promise<Marker>
  }
}

it('retains the edited casualty size through reopening without changing location [DON-404]', async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'sar-marker-size-'))
  let store = createElectronMissionStore({ userDataPath })
  try {
    const mission = await store.createMission({ name: 'Synthetic casualty readback' })
    const draft = createMarkerDraftAtCoordinate(52.0599, -9.5045, 'casualty')
    const saved = await store.upsertMarker(buildMarkerSaveInput({
      missionId: mission.id, displayOrder: 1,
      draft: { ...draft, name: 'Training', condition: 'Lost', evacuationPriority: 'Urgent' },
    }))
    expect(saved.label_size).toBe(16)
    await store.upsertMarker(buildMarkerSaveInput({
      missionId: mission.id, displayOrder: 1,
      draft: { ...createMarkerDraftFromMarker(saved), labelSize: '28' },
    }))
    await store.prepareClose()
    store.close()
    store = createElectronMissionStore({ userDataPath })
    const reopened = await store.listMarkers(mission.id)
    expect(reopened).toEqual([expect.objectContaining({ id: saved.id, lat: saved.lat, lon: saved.lon, label_size: 28 })])
    expect(createMarkerDraftFromMarker(reopened[0]!).labelSize).toBe('28')
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it.each(['V 83219 81074', 'V 80 84'])('retains %s through edit and restart, and uses the new location after a move [DON-393]', async (reference) => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'sar-marker-grid-'))
  let store = createElectronMissionStore({ userDataPath })
  try {
    const mission = await store.createMission({ name: 'Synthetic grid readback' })
    const draft = createMarkerDraftFromIrishGridReference(reference)
    const input = buildMarkerSaveInput({
      missionId: mission.id,
      displayOrder: 1,
      draft: { ...draft, name: 'Training IPP' },
    })
    const saved = await store.upsertMarker(input)
    const edit = createMarkerDraftFromMarker(saved)
    expect(saved.entered_irish_grid_ref).toBe(reference)
    expect(edit.coordinates.tm65GridRef).toBe(reference)
    await store.upsertMarker(buildMarkerSaveInput({
      missionId: mission.id,
      displayOrder: 1,
      draft: { ...edit, name: 'Renamed IPP' },
    }))
    const olderWriterInput = { ...input }
    delete olderWriterInput.entered_irish_grid_ref
    await expect(store.upsertMarker({
      ...olderWriterInput, id: saved.id, name: 'Renamed IPP',
    })).resolves.toMatchObject({ entered_irish_grid_ref: reference })

    await store.prepareClose()
    store.close()
    store = createElectronMissionStore({ userDataPath })
    const [reopened] = await store.listMarkers(mission.id)
    expect(reopened).toMatchObject({ name: 'Renamed IPP', lat: saved.lat, lon: saved.lon })
    expect(createMarkerDraftFromMarker(reopened!).coordinates.tm65GridRef).toBe(reference)

    const [lat, lon] = tm65ToWgs84(83_219.25, 81_073.9999)
    const relocated = createMarkerDraftAtCoordinate(lat, lon).coordinates
    const moved = await store.upsertMarker({
      ...input,
      id: saved.id,
      lat,
      lon,
      irish_grid_e: relocated.irishGridE,
      irish_grid_n: relocated.irishGridN,
    })
    expect(moved.entered_irish_grid_ref).toBeNull()
    expect(createMarkerDraftFromMarker(moved).coordinates.tm65GridRef).toBe('V 83219 81073')
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})

it('migrates schema 14 without guessing a typed origin for an existing marker [DON-393]', async () => {
  const userDataPath = await mkdtemp(join(tmpdir(), 'sar-legacy-marker-grid-'))
  let store = createElectronMissionStore({ userDataPath })
  try {
    const mission = await store.createMission({ name: 'Synthetic legacy profile' })
    const draft = createMarkerDraftAtCoordinate(...tm65ToWgs84(83_219, 81_074))
    const input = buildMarkerSaveInput({
      missionId: mission.id,
      displayOrder: 1,
      draft: { ...draft, name: 'Old IPP' },
    })
    await store.upsertMarker(input)
    await store.prepareClose()
    store.close()

    const database = new Database(join(userDataPath, 'mission-store.sqlite'))
    try {
      database.exec(`
        ALTER TABLE markers DROP COLUMN entered_irish_grid_ref;
        UPDATE metadata SET value = '14' WHERE key = 'schema_version';
      `)
    } finally {
      database.close()
    }

    store = createElectronMissionStore({ userDataPath })
    const [reopened] = await store.listMarkers(mission.id)
    expect(reopened).toMatchObject({
      lat: input.lat, lon: input.lon, entered_irish_grid_ref: null,
    })
    expect(createMarkerDraftFromMarker(reopened!).coordinates.tm65GridRef).toBe('V 83219 81073')
    await expect(store.upsertMarker({
      ...input, id: reopened!.id, entered_irish_grid_ref: 'V 83219 81074',
    })).resolves.toMatchObject({ entered_irish_grid_ref: null })
    await expect(store.upsertMarker({
      ...input, entered_irish_grid_ref: 'V 83219 8107',
    })).rejects.toThrow(/entered Irish Grid reference is invalid/u)
  } finally {
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
