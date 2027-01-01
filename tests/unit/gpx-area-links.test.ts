import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it, expect } from 'vitest'
import type { MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const { createElectronMissionStore } = createRequire(import.meta.url)('../../electron/mission-store.cjs') as {
  createElectronMissionStore: (args: { userDataPath: string }) => MissionStore & { close(): void }
}

it('keeps mission links by area identity across reopen, rejects stale writes and never links by name', async () => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'gpx-areas-'))
  let store = createElectronMissionStore({ userDataPath })
  try {
    const { id: missionId } = await store.createMission({ name: 'Synthetic folders' })
    const area = await store.upsertDrawing({ mission_id: missionId, type: 'search_area', name: 'SA1',
      display_order: 0, geometry_json: '{"type":"Polygon","coordinates":[]}' })
    const write = { missionId, folder: '/test/SA10', drawingId: area.id, expected: null }
    await expect(store.saveGpxAreaLink!(write)).rejects.toThrow(/recorded/)
    const bytes = Buffer.from('<gpx>synthetic</gpx>')
    await store.upsertGpxImport({
      mission_id: missionId, source_path: '/test/SA10/route.gpx', file_name: 'route.gpx',
      display_name: 'Route', geometry_json: '{"type":"MultiLineString","coordinates":[[[-9.7,52],[-9.71,52.01]]]}',
      metadata_json: '{}', content_sha256: createHash('sha256').update(bytes).digest('hex'),
      source_bytes_base64: bytes.toString('base64'), timing_class: 'undated', rejections: [],
      points: [0,1].map(i => ({ segment_index: 0, point_index: i, track_name: 'Route',
        lat: 52 + i * 0.01, lon: -9.7 - i * 0.01, elevation: null, timestamp: null })),
    })
    await expect(store.saveGpxAreaLink!({ ...write, folder: '/test/SA1' })).rejects.toThrow(/recorded/)
    await expect(store.saveGpxAreaLink!({ ...write, drawingId: 'other' })).rejects.toThrow()
    const saved = await store.saveGpxAreaLink!(write)
    expect(saved).toMatchObject([{ folder: write.folder, drawingId: area.id }])
    store.close()
    store = createElectronMissionStore({ userDataPath })
    expect(await store.listGpxAreaLinks!(missionId)).toEqual(saved)
    await expect(store.saveGpxAreaLink!(write)).rejects.toThrow(/changed/)
    const removed = await store.saveGpxAreaLink!({ ...write, drawingId: null, expected: saved[0]!.revision })
    expect(removed[0]?.drawingId).toBeNull()
    await expect(store.saveGpxAreaLink!(write)).rejects.toThrow(/changed/)
    const restored = await store.saveGpxAreaLink!({ ...write, expected: removed[0]!.revision })
    await store.finishMission(missionId)
    await expect(store.saveGpxAreaLink!({ ...write, drawingId: null, expected: restored[0]!.revision })).rejects.toThrow()
    await expect(store.createMissionArchive!(missionId)).resolves.toMatchObject({ mission_id: missionId })
    expect(await store.listGpxAreaLinks!(missionId)).toEqual(restored)
  } finally {
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  }
})
