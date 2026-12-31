import { describe, expect, it } from 'vitest'
import { annotateTrackingSnapshotHealth } from '../../src/features/tracking/tracking-snapshot-health'
import { selectNewestKnownFixes } from '../../src/features/tracking/newest-known-fix'
import { normalizeTraccarPosition } from '../../src/features/tracking/traccar-normalization'
import { describeTrackingHeadline } from '../../src/features/workspace/tracking-headline'

import { createOperationalPositionRetention } from '../../src/features/participants/operational-position-retention'
import { createParticipationScope } from '../../src/features/participants/participation-scope'
import type {
  NormalizedTrackingDevice,
  NormalizedTrackingPosition,
  TrackingSnapshot,
} from '../../src/features/tracking/tracking-types'

const DEVICE: NormalizedTrackingDevice = {
  device_id: 'device-1',
  name: 'Alpha',
  status: 'online',
  last_seen: '2026-04-06T10:59:00.000Z',
  unique_id: 'alpha-1',
  category: null,
  group_id: null,
}

const POSITION: NormalizedTrackingPosition = {
  id: 'position-1',
  device_id: DEVICE.device_id,
  lat: 52,
  lon: -9,
  altitude: null,
  speed: null,
  battery: null,
  accuracy: null,
  timestamp: '2026-04-06T10:59:00.000Z',
  timestamp_source: 'fix',
  fix_time_unverified: false,
  source: 'traccar',
  data_origin: 'live',
  cache_age_seconds: null,
  device_cache_stale: false,
}

const FIRST_SNAPSHOT: TrackingSnapshot = {
  devices: [DEVICE],
  positions: [POSITION],
  breadcrumbs: [POSITION],
  rawBreadcrumbsForPersistence: [POSITION],
}

const EMPTY_SNAPSHOT: TrackingSnapshot = {
  devices: [],
  positions: [],
  breadcrumbs: [],
  rawBreadcrumbsForPersistence: [],
}

const REMOVED_PARTICIPANT_SCOPE = createParticipationScope({
  participants: [{
    id: 'participant-1',
    mission_id: 'mission-1',
    kind: 'device',
    traccar_device_id: DEVICE.device_id,
    mission_team_id: null,
    traccar_group_id: null,
    team_name: null,
    provenance: 'explicit',
    effective_from: '2026-04-06T09:00:00.000Z',
    added_at: '2026-04-06T09:00:00.000Z',
    added_by: 'Coordinator',
    removed_at: '2026-04-06T11:00:00.000Z',
    removed_by: 'Coordinator',
  }],
  membershipEvents: [],
})

const ACTIVE_PARTICIPANT_SCOPE = createParticipationScope({
  participants: [{
    id: 'participant-1',
    mission_id: 'mission-1',
    kind: 'device',
    traccar_device_id: DEVICE.device_id,
    mission_team_id: null,
    traccar_group_id: null,
    team_name: null,
    provenance: 'explicit',
    effective_from: '2026-04-06T09:00:00.000Z',
    added_at: '2026-04-06T09:00:00.000Z',
    added_by: 'Coordinator',
    removed_at: null,
    removed_by: null,
  }],
  membershipEvents: [],
})

describe('operational position retention', () => {
  it('does not refresh an ageing correction when the raw history clock catches up [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const future = { ...POSITION, timestamp: '2026-04-06T11:10:00.000Z' }
    const corrected = { ...POSITION, id: 'good', timestamp: '2026-04-06T11:03:00.000Z' }
    const poll = (time: string, current: NormalizedTrackingPosition) => {
      const now = new Date('2026-04-06T' + time + 'Z')
      const raw = annotateTrackingSnapshotHealth({ ...FIRST_SNAPSHOT, positions: [current], breadcrumbs: [future] }, { now })
      const shown = retention.apply(raw, ACTIVE_PARTICIPANT_SCOPE, now, 'mission-1')
      return [raw.positions[0]?.device_cache_stale, shown.positions[0]?.device_cache_stale]
    }
    expect(poll('11:00:00', future)).toEqual([true, true])
    expect(poll('11:03:00', corrected)).toEqual([true, false])
    for (const time of ['11:08:05', '11:08:06', '11:10:00', '11:15:00']) {
      expect(poll(time, corrected)).toEqual([true, true])
    }
  })

  it.each(['live', 'cache'] as const)('warns when the only suspect %s position expires on omission [DON-523]', origin => {
    const retention = createOperationalPositionRetention()
    const future = { ...POSITION, timestamp: '2026-04-06T11:10:00.000Z', data_origin: origin }
    const poll = (time: string, positions: NormalizedTrackingPosition[]) => {
      const now = new Date('2026-04-06T' + time + 'Z')
      const raw = annotateTrackingSnapshotHealth({ ...FIRST_SNAPSHOT, positions, breadcrumbs: [future] },
        { now, cacheAgeMs: origin === 'cache' ? 0 : null })
      return retention.apply(raw, ACTIVE_PARTICIPANT_SCOPE, now, 'mission-1')
    }
    poll('11:00:00', [future])
    const omitted = poll(origin === 'cache' ? '11:05:01' : '11:15:01', [])
    expect(omitted.positions).toEqual([])
    expect(omitted.historyClockWarning).toBe(true)
    const fixed = poll('11:16:00', [{ ...POSITION, id: 'good', timestamp: '2026-04-06T11:16:00.000Z' }])
    expect(fixed.historyClockWarning).toBeUndefined()
    expect(fixed.positions[0]?.device_cache_stale).toBe(false)
  })

  it('keeps a new trail warning when the same poll has an older current fix [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const current = { ...POSITION, id: 'good', timestamp: '2026-04-06T11:00:00.000Z' }
    const future = { ...POSITION, id: 'future', timestamp: '2026-04-06T11:10:00.000Z' }
    retention.apply({ ...FIRST_SNAPSHOT, positions: [current] }, ACTIVE_PARTICIPANT_SCOPE,
      new Date(current.timestamp), 'mission-1')
    const result = retention.apply({ ...FIRST_SNAPSHOT, breadcrumbs: [future] }, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:00:05Z'), 'mission-1')
    expect(result.positions[0]).toMatchObject({ id: current.id, device_cache_stale: true, fix_time_ahead_of_clock: true })
  })

  it('does not use a suspect time as a recovery threshold even with multiple bad reports [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const first = { ...POSITION, timestamp: '2026-04-06T12:00:00.000Z' }
    const next = { ...first, id: 'later', timestamp: '2026-04-06T12:00:30.000Z' }
    const good = { ...first, id: 'good', timestamp: '2026-04-06T11:05:00.000Z' }
    const poll = (time: string, positions: NormalizedTrackingPosition[], breadcrumbs: NormalizedTrackingPosition[]) =>
      retention.apply({ ...FIRST_SNAPSHOT, positions, breadcrumbs }, ACTIVE_PARTICIPANT_SCOPE,
        new Date('2026-04-06T' + time + 'Z'), 'mission-1')
    poll('11:00:00', [first], [])
    poll('11:00:30', [], [first, next])
    expect(poll('11:05:00', [good], [first, next]).positions).toEqual([good])
    const freshConflict = { ...first, id: 'new', timestamp: '2026-04-06T11:55:00.000Z' }
    expect(poll('11:05:30', [first], [freshConflict]).positions[0]).toMatchObject({
      id: good.id, device_cache_stale: true, fix_time_ahead_of_clock: true,
    })
  })

  it('uses the saved receipt to distinguish an already corrected position on restart [DON-523]', () => {
    const raw = { ...POSITION, timestamp: '2026-04-06T11:20:00.000Z' }
    const retention = createOperationalPositionRetention()
    for (const time of ['11:00:00', '11:20:00']) {
      retention.apply({ ...FIRST_SNAPSHOT, positions: [raw], breadcrumbs: [raw] }, ACTIVE_PARTICIPANT_SCOPE,
        new Date('2026-04-06T' + time + 'Z'), 'mission-1')
    }
    const saved = retention.markForCache(raw)
    expect(saved.clock_conflict_received_at).toBe('2026-04-06T11:00:00.000Z')
    const good = { ...POSITION, id: 'good', timestamp: '2026-04-06T11:05:00.000Z' }
    const poll = (current: NormalizedTrackingPosition) => createOperationalPositionRetention().apply(
      { ...FIRST_SNAPSHOT, positions: [current], breadcrumbs: [saved, current] }, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:05:30Z'), 'mission-1')
    expect(poll(good).positions).toEqual([good])
    expect(poll(POSITION).positions[0]?.fix_time_ahead_of_clock).toBe(true)
  })

  it('does not poison superseded current or legacy rows after a clock step and refreshed history [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const latest = { ...POSITION, id: 'later', timestamp: '2026-04-06T11:01:00.000Z' }
    const legacy = [{ ...POSITION, id: '' }, { ...latest, id: '' }]
    const poll = (time: string, positions: NormalizedTrackingPosition[], breadcrumbs: NormalizedTrackingPosition[]) =>
      retention.apply({ ...FIRST_SNAPSHOT, positions, breadcrumbs }, ACTIVE_PARTICIPANT_SCOPE,
        new Date('2026-04-06T' + time + 'Z'), 'mission-1')
    poll('11:00:00', [POSITION], legacy)
    poll('11:01:00', [latest], [])
    const changed = poll('10:50:00', [latest], [...legacy, POSITION])
    expect(changed.breadcrumbs.some(row => row.fix_time_suspect)).toBe(false)
  })

  it('distinguishes a slow server from locally established clock conflicts after restart [DON-523]', () => {
    const sound = { ...normalizeTraccarPosition({ id: 21, deviceId: 1, latitude: 52, longitude: -9,
      fixTime: '2026-04-06T10:59:55Z', serverTime: '2026-04-06T10:57:00Z' }, 'live'), device_id: DEVICE.device_id }
    const poll = (positions: NormalizedTrackingPosition[], breadcrumbs: NormalizedTrackingPosition[]) => {
      const current = createOperationalPositionRetention().apply({ ...FIRST_SNAPSHOT, positions, breadcrumbs },
        ACTIVE_PARTICIPANT_SCOPE, new Date('2026-04-06T11:00:00Z'), 'mission-1')
      return describeTrackingHeadline({
        positions: current.positions,
        status: { mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: null, warning: null,
          historyClockWarning: current.historyClockWarning },
        phase: 'active', ingestRejected: 0, evidenceState: 'healthy', evidenceLossAcknowledged: false,
        conflictCount: 0, stationaryCount: 0, notedCount: 0, coverage: { status: 'inactive' },
        hiddenLocationCount: 0, allLocationsHidden: false, mapUpdateFailed: false,
      })
    }
    expect(poll([sound], [sound]).text).toBe('Tracking OK')
    const restarted = poll([], [{ ...sound, fix_time_suspect: true }])
    expect(restarted.problems).toContain('Check trail time')
    expect(restarted.text).toContain('Confirm the location by radio')
  })

  it('does not let delayed sound reports clear a later clock contradiction [DON-523]', () => {
    const future = { ...POSITION, id: 'bad', timestamp: '2026-04-06T11:10:00.000Z' }
    const older = { ...POSITION, id: 'late', timestamp: '2026-04-06T10:58:00.000Z' }
    const fresh = { ...POSITION, id: 'recovery', timestamp: '2026-04-06T11:00:20.000Z' }
    for (const historyFirst of [true, false]) {
      const retention = createOperationalPositionRetention()
      const poll = (position: NormalizedTrackingPosition, seconds: number, breadcrumbs: NormalizedTrackingPosition[] = []) =>
        retention.apply({ ...FIRST_SNAPSHOT, positions: [position], breadcrumbs }, ACTIVE_PARTICIPANT_SCOPE,
          new Date(Date.parse('2026-04-06T11:00:00Z') + seconds * 1000), 'mission-1').positions[0]
      poll(POSITION, 0, historyFirst ? [future] : [])
      expect(poll(future, 5)).toMatchObject({ device_cache_stale: true, fix_time_ahead_of_clock: true })
      expect(poll(older, 10)).toMatchObject({ id: POSITION.id, device_cache_stale: true, fix_time_ahead_of_clock: true })
      expect(poll(fresh, 20)).toEqual(fresh)
    }
  })

  it('warns when a smaller time could mean either a correction or a delayed report [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const fast = { ...POSITION, timestamp: '2026-04-06T11:01:30.000Z' }
    const poll = (position: NormalizedTrackingPosition, time: string) =>
      retention.apply({ ...FIRST_SNAPSHOT, positions: [position], breadcrumbs: [] }, ACTIVE_PARTICIPANT_SCOPE,
        new Date('2026-04-06T' + time + 'Z'), 'mission-1').positions[0]
    expect(poll(fast, '11:00:00')).toEqual(fast)
    const uncertain = { ...POSITION, id: 'changed', lat: 52.003, timestamp: '2026-04-06T11:00:10.000Z' }
    expect(poll(uncertain, '11:00:10')).toMatchObject({ id: POSITION.id, device_cache_stale: true })
    const recovery = { ...uncertain, id: 'next', timestamp: '2026-04-06T11:01:31.000Z' }
    expect(poll(recovery, '11:01:31')).toEqual(recovery)
  })

  it('clamps a retained cache age and lets a live fix replace an expired cache [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const poll = (position: NormalizedTrackingPosition, time: string) =>
      retention.apply({ ...FIRST_SNAPSHOT, positions: [position], breadcrumbs: [] }, ACTIVE_PARTICIPANT_SCOPE,
        new Date('2026-04-06T' + time + 'Z'), 'mission-1').positions[0]
    const cached = { ...POSITION, data_origin: 'cache' as const, cache_age_seconds: 30 }
    poll(cached, '11:00:00')
    const earlier = { ...POSITION, id: 'earlier', timestamp: '2026-04-06T10:58:59.000Z' }
    expect(poll(earlier, '10:59:00')?.cache_age_seconds).toBe(0)
    poll({ ...cached, cache_age_seconds: 301 }, '11:00:00')
    expect(poll(earlier, '11:00:01')?.id).toBe('earlier')
  })

  it('keeps an impossible time suspect across polls and delayed history, without poisoning corrected fixes [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const future = { ...POSITION, timestamp: '2026-04-06T11:10:00.000Z' }
    const corrected = { ...POSITION, id: '2', lat: 52.001, timestamp: '2026-04-06T11:08:30.000Z' }
    const poll = (time: string, position: NormalizedTrackingPosition, breadcrumbs: NormalizedTrackingPosition[] = []) =>
      retention.apply({ ...FIRST_SNAPSHOT, positions: [position], breadcrumbs }, ACTIVE_PARTICIPANT_SCOPE,
        new Date('2026-04-06T' + time + 'Z'), 'mission-1')
    poll('11:00:00', future)
    const repeated = poll('11:08:05', { ...future })
    expect(repeated.positions[0]).toMatchObject({ device_cache_stale: true, fix_time_suspect: true })
    expect(repeated.devices[0]?.last_seen).toBe(DEVICE.last_seen)
    expect(poll('11:08:35', corrected).positions).toEqual([corrected])
    const delayed = poll('11:10:05', corrected, [{ ...future }])
    expect(selectNewestKnownFixes(delayed.positions, delayed.breadcrumbs)).toEqual([corrected])
    expect(delayed.breadcrumbs[0]?.timestamp).toBe(future.timestamp)
    expect(poll('11:10:06', POSITION).positions).toEqual([corrected])
    expect(poll('11:10:07', { ...future }).positions).toEqual([corrected])
    expect(poll('11:10:08', { ...future, timestamp: '2026-04-06T11:10:08.000Z' }).positions[0]?.device_cache_stale).toBe(false)
    for (const time of ['11:16:00', '11:16:30']) {
      expect(poll(time, POSITION).positions[0]).toMatchObject({ timestamp: '2026-04-06T11:10:08.000Z', device_cache_stale: true })
    }
  })

  it('warns temporarily after a backwards step without poisoning a previously sound observation [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const breadcrumbs = [POSITION]
    const poll = (time: string) => retention.apply({ ...FIRST_SNAPSHOT, breadcrumbs }, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T' + time + 'Z'), 'mission-1')
    expect(poll('11:00:00').positions).toEqual([POSITION])
    const stepped = poll('10:56:00')
    expect(stepped.positions[0]?.fix_time_ahead_of_clock).toBe(true)
    expect(stepped.breadcrumbs[0]?.fix_time_suspect).toBeUndefined()
    expect(retention.markForCache(POSITION).fix_time_suspect).toBeUndefined()
    expect(poll('11:00:00').positions).toEqual([POSITION])
  })

  it('updates health without rereading unchanged history on omitted polls [DON-427]', () => {
    let reads = 0
    const breadcrumbs = Array.from({ length: 100_000 }, (_, i) => ({
      ...POSITION, id: String(i),
      get timestamp() { reads++; return i === 99_999 ? '2026-04-06T11:10:00.000Z' : POSITION.timestamp },
    }))
    const retention = createOperationalPositionRetention()
    retention.apply({ ...FIRST_SNAPSHOT, breadcrumbs }, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:00:00Z'), 'mission-1')
    reads = 0
    const omitted = { ...EMPTY_SNAPSHOT, breadcrumbs }
    for (let i = 1; i < 30; i++) {
      const current = retention.apply(omitted, ACTIVE_PARTICIPANT_SCOPE,
        new Date(Date.parse('2026-04-06T11:00:00Z') + i * 1000), 'mission-1')
      expect(current.breadcrumbs.at(-1)?.fix_time_suspect).toBe(true)
    }
    expect(retention.apply(omitted, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:01:00Z'), 'mission-1').positions[0]?.fix_time_ahead_of_clock).toBe(true)
    expect(retention.apply(omitted, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:05:00Z'), 'mission-1').positions[0]).toMatchObject({
      id: POSITION.id, device_cache_stale: true, fix_time_ahead_of_clock: true,
    })
    expect(retention.apply(omitted, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:10:01Z'), 'mission-1').historyClockWarning).toBe(true)
    for (let i = 1; i < 10; i++) {
      const skewed = { ...POSITION, id: 'skew-' + i, timestamp: new Date(Date.parse('2026-04-06T11:01:00Z') + i * 1000).toISOString(),
        fix_time_suspect: true as const }
      retention.apply({ ...omitted, positions: [skewed] }, ACTIVE_PARTICIPANT_SCOPE,
        new Date(skewed.timestamp), 'mission-1')
    }
    expect(reads).toBe(0)
  })

  it('keeps a marker whose fix time is ahead of a slow laptop clock when a later poll omits the device [DON-349 M-06]', () => {
    // The laptop clock is three minutes slow, so every fix looks future-dated.
    // That is labelled, not a reason to drop the marker or its warning.
    const retention = createOperationalPositionRetention()
    const aheadOfClock: NormalizedTrackingPosition = { ...POSITION, device_cache_stale: true, fix_time_ahead_of_clock: true }
    const first = retention.apply({ ...FIRST_SNAPSHOT, positions: [aheadOfClock] },
      ACTIVE_PARTICIPANT_SCOPE, new Date('2026-04-06T10:56:00.000Z'), 'mission-1')
    expect(first.positions).toEqual([expect.objectContaining({ fix_time_ahead_of_clock: true })])

    const omitted = retention.apply({ ...EMPTY_SNAPSHOT, devices: [DEVICE] }, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T10:56:05.000Z'), 'mission-1')

    expect(omitted.positions).toEqual([expect.objectContaining({
      device_id: DEVICE.device_id,
      device_cache_stale: true,
      fix_time_ahead_of_clock: true,
    })])
    expect(omitted.devices.map((device) => device.device_id)).toEqual([DEVICE.device_id])
  })

  it('keeps a sound current marker instead of switching it to an impossible breadcrumb [DON-523]', () => {
    const retention = createOperationalPositionRetention()
    const futureBreadcrumb: NormalizedTrackingPosition = {
      ...POSITION,
      id: 'breadcrumb-future',
      timestamp: '2026-04-06T11:05:00.000Z',
    }
    const observedAt = new Date('2026-04-06T11:00:00.000Z')
    retention.apply({ ...FIRST_SNAPSHOT, breadcrumbs: [POSITION, futureBreadcrumb] },
      ACTIVE_PARTICIPANT_SCOPE, observedAt, 'mission-1')

    const omitted = retention.apply({ ...EMPTY_SNAPSHOT, devices: [DEVICE], breadcrumbs: [POSITION, futureBreadcrumb] },
      ACTIVE_PARTICIPANT_SCOPE, new Date('2026-04-06T11:00:05.000Z'), 'mission-1')

    expect(omitted.breadcrumbs[1]?.fix_time_suspect).toBe(true)
    expect(selectNewestKnownFixes(omitted.positions, omitted.breadcrumbs)[0]).toMatchObject({
      id: POSITION.id, device_cache_stale: true, fix_time_ahead_of_clock: true,
    })
    const fixed = { ...POSITION, id: 'fixed', timestamp: '2026-04-06T11:00:10.000Z' }
    const recovered = retention.apply({ ...FIRST_SNAPSHOT, positions: [fixed], breadcrumbs: [POSITION, futureBreadcrumb] },
      ACTIVE_PARTICIPANT_SCOPE, new Date(fixed.timestamp), 'mission-1')
    expect(recovered.positions).toEqual([fixed])
    expect(selectNewestKnownFixes(recovered.positions, recovered.breadcrumbs)).toEqual([fixed])
  })

  it('advances retained cache age and expires by cache age after an omitted current row [DON-267]', () => {
    const retention = createOperationalPositionRetention()
    const observedAt = new Date('2026-04-06T11:00:00.000Z')
    retention.apply({ ...FIRST_SNAPSHOT, positions: [{ ...POSITION, data_origin: 'cache', cache_age_seconds: 240 }] },
      ACTIVE_PARTICIPANT_SCOPE, observedAt, 'mission-1')
    const retained = retention.apply(EMPTY_SNAPSHOT, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:00:30.000Z'), 'mission-1')
    expect(retained.positions).toEqual([expect.objectContaining({ data_origin: 'cache', cache_age_seconds: 270 })])
    const expired = retention.apply(EMPTY_SNAPSHOT, ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:01:01.000Z'), 'mission-1')
    expect(expired.positions).toEqual([])
  })
  it('does not carry a removed participant marker across a later poll that omits it [DON-374]', () => {
    const retention = createOperationalPositionRetention()

    // Accepted while still taking part.
    const first = retention.apply(
      FIRST_SNAPSHOT,
      ACTIVE_PARTICIPANT_SCOPE,
      new Date('2026-04-06T10:59:30.000Z'),
      'mission-1',
    )
    expect(first.positions).toEqual([POSITION])
    // Removed at 11:00; the next poll omits the device.
    const later = retention.apply(
      EMPTY_SNAPSHOT,
      REMOVED_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:02:00.000Z'),
      'mission-1',
    )

    expect(later.devices).toEqual([])
    expect(later.positions).toEqual([])
  })

  it('drops retained markers after the stale threshold', () => {
    const retention = createOperationalPositionRetention()

    retention.apply(
      FIRST_SNAPSHOT,
      REMOVED_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:00:00.000Z'),
      'mission-1',
    )
    const later = retention.apply(
      EMPTY_SNAPSHOT,
      REMOVED_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:05:01.000Z'),
      'mission-1',
    )

    expect(later.devices).toEqual([])
    expect(later.positions).toEqual([])
  })

  it('never carries a retained marker into another mission', () => {
    const retention = createOperationalPositionRetention()

    retention.apply(
      FIRST_SNAPSHOT,
      REMOVED_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:00:00.000Z'),
      'mission-1',
    )
    const nextMission = retention.apply(
      EMPTY_SNAPSHOT,
      REMOVED_PARTICIPANT_SCOPE,
      new Date('2026-04-06T11:02:00.000Z'),
      'mission-2',
    )

    expect(nextMission.devices).toEqual([])
    expect(nextMission.positions).toEqual([])
  })
})
