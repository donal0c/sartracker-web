import { expect, it } from 'vitest'

import { createBrowserBreadcrumbRemovals } from '../../src/features/browser-validation/browser-breadcrumb-removals'

it('forgets a harness preview for its mission, as the desktop store does', async () => {
  const position = { id: 'p', mission_id: 'm', device_id: 'a', lat: 52, lon: -9, timestamp: '2026-12-01T08:00:00.000Z' }
  const store = createBrowserBreadcrumbRemovals({
    read: () => ({ missionEvents: [], positions: [position as never], drawings: [] }), assertWritable: () => undefined, append: () => undefined,
  })
  const { token } = await store.previewBreadcrumbRemoval({ missionId: 'm', mode: 'points', points: [{ lon: -9, lat: 52, radiusMetres: 5 }] })
  expect(await store.cancelBreadcrumbRemovalPreview({ missionId: 'other' })).toBe(false)
  expect(await store.cancelBreadcrumbRemovalPreview({ missionId: 'm' })).toBe(true)
  await expect(store.confirmBreadcrumbRemoval({ missionId: 'm', token, reason: 'x' })).rejects.toThrow(/out of date/u)
})
