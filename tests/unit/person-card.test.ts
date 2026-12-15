import { expect, it } from 'vitest'
import { buildPeopleRows, describeCardTime } from '../../src/features/workspace/people-model'
import { buildDeviceWorkspaceRows } from '../../src/features/tracking/device-workspace-model'
import { normalizeTraccarDevice, normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import { formatOperatorLocalTimestamp } from '../../src/features/tracking/operator-time'
import { createCachedTrackingSnapshot, parseTrackingCachePayload, serializeTrackingCachePayload } from '../../src/features/tracking/tracking-cache-payload'

const now = Date.parse('2026-12-15T12:00:00Z')
const fresh = { fixTime: '2026-12-15T11:55:00Z', fixTimeUnverified: false, stale: false }

it('ages the displayed fix even if polling stops and preserves a stale flag from the current report', () => {
  expect(describeCardTime(fresh, now)).toEqual({ age: '5 min ago', warning: false })
  expect(describeCardTime(fresh, now + 1)).toEqual({ age: '5 min ago', warning: true })
  expect(describeCardTime({ ...fresh, stale: true }, now)).toMatchObject({ warning: true })
})

it('does not present a missing, invalid, fallback or future clock as a fresh GPS fix', () => {
  for (const fix of [{ fixTime: null }, { fixTime: 'bad' }, { fixTimeUnverified: true }, { fixTime: '2026-12-15T12:15:00Z' }]) {
    expect(describeCardTime({ ...fresh, ...fix }, now)).toMatchObject({ age: expect.stringMatching(/unknown/i), warning: true })
  }
})

it('distinguishes clock uncertainty from an old fix in the People list and card', () => {
  for (const timing of [{ fixTime: '2026-12-15T12:15:00Z' }, { serverTime: '2026-12-15T11:59:00Z' }, { serverTime: '2026-12-15T12:15:00Z' }]) {
    const position = normalizeTraccarPosition({ id: 2, deviceId: 1, latitude: 52, longitude: -9.7, valid: true, ...timing }, 'live')
    const [person] = buildPeopleRows(buildDeviceWorkspaceRows({
      devices: [normalizeTraccarDevice({ id: 1, name: 'Alpha', status: 'online' })],
      positions: [{ ...position, device_cache_stale: Date.parse(position.timestamp) > now }], breadcrumbs: [],
    }, [], undefined, {}, 'online'), now)
    expect(person?.cardWarning).toBe(true)
    for (const text of [person?.cardStatus, person?.statusText]) {
      expect(text).toMatch(/age unknown/i)
      expect(text).toMatch(Date.parse(position.timestamp) > now ? /ahead of laptop clock/i : /time not verified/i)
      expect(text).not.toMatch(/out of date|just now|minutes? ago/i)
    }
  }
})

it('restoring the tracking cache preserves only reported contact and never substitutes GPS, server or cache time', () => {
  const cachedAt = new Date(now).toISOString()
  for (const lastUpdate of [null, '2026-12-15T11:58:37.000Z']) {
    const restored = createCachedTrackingSnapshot(parseTrackingCachePayload(serializeTrackingCachePayload({
      cached_at: cachedAt,
      devices: [normalizeTraccarDevice({ id: 1, name: 'Alpha', lastUpdate, status: 'online' })],
      positions: [normalizeTraccarPosition({ id: 3, deviceId: 1, latitude: 52, longitude: -9.7, valid: true,
        fixTime: '2026-12-15T11:40:00.000Z', serverTime: '2026-12-15T11:59:27.000Z' }, 'cache')],
      breadcrumbs: [],
    })))
    const [person] = buildPeopleRows(buildDeviceWorkspaceRows(restored, []), now, { live: false, lastConfirmedAt: cachedAt })
    expect(person).toMatchObject({
      cardWarning: true, cardStatus: 'Last known · Out of date · Position 20 min ago',
      lastContact: lastUpdate ? formatOperatorLocalTimestamp(lastUpdate) : 'Unknown',
    })
  }
})
