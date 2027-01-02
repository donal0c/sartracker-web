import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

import { expect, it, vi } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the sandbox preload exposes an untyped bridge
type Any = any

/** Runs the real sandbox preload and returns its mission store. */
function load() {
  const invoke = vi.fn(async (...args: unknown[]) => args)
  let bridge: Any
  runInNewContext(readFileSync('electron/preload.cjs', 'utf8'), {
    process: { platform: 'linux' }, TextEncoder, window: { addEventListener: vi.fn() },
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name: string, value: Any) => { bridge = value } },
      ipcRenderer: { invoke, sendSync: () => ({ ok: true }), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() },
    }),
  })
  return { store: bridge.missionStore, invoke }
}

it('passes on only known, bounded fields of a breadcrumb removal', async () => {
  const { store, invoke } = load()
  await store.previewBreadcrumbRemoval({ missionId: 'm', mode: 'points', deviceIds: ['a'], from: null,
    points: [{ lon: -9, lat: 52, radiusMetres: 5, extra: 'x'.repeat(50) }], huge: 'x'.repeat(50) })
  expect(JSON.parse(JSON.stringify(invoke.mock.lastCall))).toEqual(['sartracker:mission-store:preview-breadcrumb-removal', {
    missionId: 'm', mode: 'points', deviceIds: ['a'], from: null, points: [{ lon: -9, lat: 52, radiusMetres: 5 }],
  }])
  await store.confirmBreadcrumbRemoval({ missionId: 'm', token: 't', reason: 'Drive\nhome', extra: 1 })
  expect(JSON.parse(JSON.stringify(invoke.mock.lastCall))[1]).toEqual({ missionId: 'm', token: 't', reason: 'Drive\nhome' })
  await store.cancelBreadcrumbRemovalPreview('t')
  expect(invoke.mock.lastCall?.[1]).toBe('t')
  await store.cancelBreadcrumbRemovalPreview({ missionId: 'm', extra: 1 })
  expect(JSON.parse(JSON.stringify(invoke.mock.lastCall))[1]).toEqual({ missionId: 'm' })
})

it('refuses oversized input before it is copied to the main process', () => {
  const { store, invoke } = load()
  const choice = { missionId: 'm', mode: 'outside_areas', areaIds: ['a'] }
  for (const input of [null, { ...choice, areaIds: Array(1_001).fill('a') }, { ...choice, deviceIds: Array(10_001).fill('a') },
    { ...choice, missionId: 'x'.repeat(801) }, { ...choice, shape: Array(1_001).fill([0, 0]) }, { ...choice, from: 'x'.repeat(65) }]) {
    expect(() => store.previewBreadcrumbRemoval(input)).toThrow(/invalid/u)
  }
  expect(() => store.readBreadcrumbRemovals({})).toThrow(/invalid/u)
  expect(() => store.cancelBreadcrumbRemovalPreview({ missionId: 'x'.repeat(801) })).toThrow(/invalid/u)
  expect(() => store.restoreBreadcrumbRemoval({ missionId: 'm', removalId: 'x'.repeat(201) })).toThrow(/invalid/u)
  expect(() => store.confirmBreadcrumbRemoval({ missionId: 'm', token: 't', reason: 'x'.repeat(4_001) })).toThrow(/too long/u)
  expect(invoke).not.toHaveBeenCalled()
})
