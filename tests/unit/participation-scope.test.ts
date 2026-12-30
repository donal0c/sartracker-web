import { describe, expect, it } from 'vitest'

import { createParticipationScope } from '../../src/features/participants/participation-scope'
import { hasSuspectTrail } from '../../src/features/workspace/trail-display-problem'
import type {
  GroupMembershipEvent,
  MissionParticipant,
  ParticipantBackfillCheckpoint,
} from '../../src/infrastructure/mission-store/tauri-mission-store'

describe('participation scope [DON-271]', () => {
  it('limits suspect trail notices and recovered cache contacts to eligible participants [DON-400]', () => {
    const now = '2026-08-20T11:00:00.000Z'
    const scope = createParticipationScope({ participants: [participant({ effective_from: now })], membershipEvents: [] })
    expect(hasSuspectTrail([{ deviceId: 'other', time: Date.parse(now) }], scope, now)).toBe(false)
    expect(hasSuspectTrail([{ deviceId: '11', time: Date.parse(now) }], scope, now)).toBe(true)
    const prior = { ...position('11', '2026-08-20T10:00:00.000Z'), data_origin: 'cache' as const }
    const device = { device_id: '11', name: 'Radio', unique_id: null, category: null,
      status: 'unknown' as const, last_seen: prior.timestamp, suspect_contact: true as const }
    expect(scope.filterSnapshot({ devices: [device], positions: [prior], breadcrumbs: [prior] }, now))
      .toMatchObject({ devices: [{ last_seen: null }], positions: [], breadcrumbs: [] })
  })
  it('reuses unchanged trails only for the same live selection and history [DON-427]', () => {
    const scope = createParticipationScope({
      participants: [
        participant({ removed_at: '2026-08-20T11:00:00.000Z' }),
        participant({ kind: 'group', traccar_device_id: null, mission_team_id: 'team-101' }),
      ],
      membershipEvents: [membership({ sequence: 1 })],
    })
    const before = '2026-08-20T10:59:59.999Z'
    const end = '2026-08-20T11:00:00.000Z'
    const breadcrumbs = [position('11'), position('12')]
    const snapshot = { devices: [], positions: [], breadcrumbs, rawBreadcrumbsForPersistence: breadcrumbs }
    expect(scope.filterSnapshot(snapshot, before).breadcrumbs).toBe(breadcrumbs)
    const reduced = scope.filterSnapshot(snapshot, end)
    expect(reduced.breadcrumbs).toEqual([breadcrumbs[1]])
    expect(scope.filterSnapshot(snapshot, end).breadcrumbs).toBe(reduced.breadcrumbs)
    expect(reduced.rawBreadcrumbsForPersistence).toBe(breadcrumbs)
    expect(scope.filterEvidenceSnapshot(snapshot, end).breadcrumbs).toBe(breadcrumbs)
    expect(scope.filterSnapshot(snapshot, before).breadcrumbs).toBe(breadcrumbs)

    const late = position('12', '2026-08-20T10:55:00.000Z')
    const changed = { ...snapshot, breadcrumbs: [breadcrumbs[0]!, late] }
    expect(scope.filterSnapshot(changed, end).breadcrumbs).toEqual([late])
  })

  it('rechecks which radio is live when the count stays the same [DON-427]', () => {
    const change = '2026-08-20T11:00:00.000Z'
    const scope = createParticipationScope({
      participants: [
        participant({ removed_at: change }),
        participant({ id: 'participant-12', traccar_device_id: '12', effective_from: change,
          // Someone still selected from a later time than now would count as chosen on a fast clock.
          removed_at: '2026-08-20T12:00:00.000Z' }),
      ],
      membershipEvents: [],
    })
    const before = position('11')
    const after = position('12', change)
    const snapshot = { devices: [], positions: [], breadcrumbs: [before, after] }
    expect(scope.filterSnapshot(snapshot, before.timestamp).breadcrumbs).toEqual([before])
    expect(scope.filterSnapshot(snapshot, change).breadcrumbs).toEqual([after])
    expect(scope.filterEvidenceSnapshot(snapshot, change).breadcrumbs).toEqual([before, after])
  })

  it('keeps everyone on the live map when the laptop clock moves back after Start [audit B4]', () => {
    const fastStart = '2026-08-20T11:00:00.000Z'
    const corrected = '2026-08-20T10:00:00.000Z'
    const team = participant({
      id: 'participant-team', kind: 'group', traccar_device_id: null, mission_team_id: 'team-101',
      effective_from: fastStart, added_at: fastStart,
    })
    const scope = createParticipationScope({
      participants: [participant({ effective_from: fastStart, added_at: fastStart }), team],
      membershipEvents: [
        membership({ sequence: 1, observed_at: fastStart }),
        membership({ id: 'left-13', sequence: 2, traccar_device_id: '13', observed_at: fastStart }),
        // 13 left the group after the clock was corrected, so its time is earlier.
        membership({ id: 'left-13b', sequence: 3, traccar_device_id: '13', change: 'left', observed_at: corrected }),
      ],
    })
    const positions = ['11', '12', '13', '14'].map((id) => position(id, corrected))
    const snapshot = { devices: ['11', '12', '13', '14'].map(device), positions, breadcrumbs: [] }

    const live = scope.filterSnapshot(snapshot, corrected)
    expect(live.positions.map((item) => item.device_id)).toEqual(['11', '12'])
    expect(live.devices.map((item) => item.device_id)).toEqual(['11', '12'])
    // The recorded start is not silently rewritten: evidence waits for the audited correction.
    expect(scope.filterEvidenceSnapshot(snapshot, corrected).positions).toEqual([])
  })

  it('keeps a device record for anyone chosen on a fast clock or still waiting for history [audit B4]', () => {
    const now = '2026-08-20T10:10:00.000Z'
    const scope = createParticipationScope({
      participants: [participant({ effective_from: '2026-08-20T11:00:00.000Z', added_at: '2026-08-20T11:00:00.000Z' })],
      membershipEvents: [],
      backfillCheckpoints: [
        checkpoint({ traccar_device_id: '12', window_from: '2026-08-20T10:00:00.000Z', window_to: '2026-08-20T10:07:00.000Z', completed: 0 }),
        checkpoint({ traccar_device_id: '13', window_from: '2026-08-20T10:00:00.000Z', window_to: '2026-08-20T10:07:00.000Z', completed: 1 }),
      ],
    })
    const snapshot = { devices: ['11', '12', '13', '14'].map(device), positions: [], breadcrumbs: [] }
    expect(scope.filterEvidenceSnapshot(snapshot, now).devices.map((item) => item.device_id)).toEqual(['11', '12'])
  })

  it('does not bring back someone removed before the clock moved back [audit B4]', () => {
    const scope = createParticipationScope({
      participants: [participant({
        effective_from: '2026-08-20T11:00:00.000Z', added_at: '2026-08-20T11:00:00.000Z',
        removed_at: '2026-08-20T11:05:00.000Z',
      })],
      membershipEvents: [],
    })
    expect(scope.operationalDeviceIdsAt('2026-08-20T10:10:00.000Z')).toEqual([])
  })

  it('evaluates direct participant windows at each fix timestamp', () => {
    const scope = createParticipationScope({
      participants: [participant({
        traccar_device_id: '11',
        effective_from: '2026-08-20T09:00:00.000Z',
        removed_at: '2026-08-20T11:00:00.000Z',
      })],
      membershipEvents: [],
    })

    expect(scope.includesAt('11', '2026-08-20T08:59:59.999Z')).toBe(false)
    expect(scope.includesAt('11', '2026-08-20T09:00:00.000Z')).toBe(true)
    expect(scope.includesAt('11', '2026-08-20T10:59:59.999Z')).toBe(true)
    expect(scope.includesAt('11', '2026-08-20T11:00:00.000Z')).toBe(false)
  })

  it('admits a 48 h lookback exactly from mission start for a history-only participant [DON-291]', () => {
    const missionStart = '2026-09-27T06:00:00.000Z'
    const scope = createParticipationScope({
      participants: [participant({
        traccar_device_id: '11', effective_from: missionStart, added_at: '2026-09-29T06:05:00.000Z',
      })],
      membershipEvents: [],
      backfillCheckpoints: [checkpoint({
        traccar_device_id: '11', window_from: missionStart, window_to: '2026-09-29T06:05:00.000Z',
      })],
    })

    expect(scope.includesAt('11', '2026-09-27T05:59:59.999Z')).toBe(false)
    expect(scope.includesAt('11', missionStart)).toBe(true)
    expect(scope.includesAt('11', '2026-09-29T04:00:00.000Z')).toBe(true)
    expect(scope.includesAt('13', '2026-09-29T04:00:00.000Z')).toBe(false)
    expect(scope.historicalDeviceIdsThrough('2026-09-29T06:10:00.000Z')).toEqual(['11'])
  })

  it('finds the first authorized evidence timestamp inside a fetched history range', () => {
    const scope = createParticipationScope({
      participants: [participant({
        traccar_device_id: '11',
        effective_from: '2026-08-20T10:00:00.000Z',
        removed_at: '2026-08-20T11:00:00.000Z',
      })],
      membershipEvents: [],
    })

    expect(scope.firstEvidenceTimestampAtOrAfter(
      '11',
      '2026-08-20T08:00:00.000Z',
      '2026-08-20T12:00:00.000Z',
    )).toBe('2026-08-20T10:00:00.000Z')
    expect(scope.firstEvidenceTimestampAtOrAfter(
      '11',
      '2026-08-20T11:00:00.000Z',
      '2026-08-20T12:00:00.000Z',
    )).toBeNull()
  })

  it('keeps someone who left out after the clock passes the fast time they joined at [audit B4]', () => {
    const fast = '2026-08-20T11:00:00.000Z'
    const left = '2026-08-20T10:20:00.000Z'
    const group = (effectiveFrom: string) => participant({
      id: 'group', kind: 'group', traccar_device_id: null, mission_team_id: 'team-101', effective_from: effectiveFrom, added_at: fast,
    })
    const events = [
      membership({ sequence: 1, observed_at: fast }),
      membership({ id: 'left', sequence: 2, change: 'left', observed_at: left }),
    ]
    const started = createParticipationScope({ participants: [group(fast)], membershipEvents: events })
    // Selected "from the start", so a history window also runs up to the fast time.
    const backdated = createParticipationScope({
      participants: [group('2026-08-20T09:30:00.000Z')], membershipEvents: events,
      backfillCheckpoints: [checkpoint({ window_from: '2026-08-20T09:30:00.000Z', window_to: fast })],
    })
    for (const scope of [started, backdated]) {
      for (const time of ['2026-08-20T10:30:00.000Z', '2026-08-20T11:05:00.000Z']) {
        expect(scope.includesAt('12', time)).toBe(false)
        expect(scope.operationalDeviceIdsAt(time)).toEqual([])
      }
    }
    expect(backdated.includesAt('12', '2026-08-20T10:19:59.000Z')).toBe(true)
    const rejoined = createParticipationScope({ participants: [group('2026-08-20T09:30:00.000Z')],
      membershipEvents: [...events, membership({ id: 'back', sequence: 3, observed_at: '2026-08-20T10:40:00.000Z' })] })
    expect(rejoined.includesAt('12', '2026-08-20T10:30:00.000Z')).toBe(false)
    expect(rejoined.includesAt('12', '2026-08-20T11:05:00.000Z')).toBe(true)
  })

  it('auto-follows selected group membership only from observation time', () => {
    const scope = createParticipationScope({
      participants: [participant({
        id: 'participant-group', kind: 'group', traccar_device_id: null,
        mission_team_id: 'team-101', effective_from: '2026-08-20T08:00:00.000Z',
      })],
      membershipEvents: [
        membership({ change: 'member', observed_at: '2026-08-20T09:00:00.000Z' }),
        membership({ change: 'left', observed_at: '2026-08-20T10:00:00.000Z' }),
      ],
    })

    expect(scope.includesAt('12', '2026-08-20T08:59:59.999Z')).toBe(false)
    expect(scope.includesAt('12', '2026-08-20T09:00:00.000Z')).toBe(true)
    expect(scope.includesAt('12', '2026-08-20T10:00:00.000Z')).toBe(false)
  })

  it('retains devices with earlier authorized evidence after their live window closes', () => {
    const scope = createParticipationScope({
      participants: [
        participant({
          traccar_device_id: '11',
          removed_at: '2026-08-20T11:00:00.000Z',
        }),
        participant({
          id: 'participant-group', kind: 'group', traccar_device_id: null,
          mission_team_id: 'team-101', effective_from: '2026-08-20T08:00:00.000Z',
        }),
      ],
      membershipEvents: [
        membership({ change: 'member', observed_at: '2026-08-20T09:00:00.000Z' }),
        membership({ change: 'left', observed_at: '2026-08-20T10:00:00.000Z', sequence: 2 }),
      ],
    })

    expect(scope.activeDeviceIdsAt('2026-08-20T14:00:00.000Z')).toEqual([])
    expect(scope.historicalDeviceIdsThrough('2026-08-20T14:00:00.000Z')).toEqual([
      '11',
      '12',
    ])
  })

  it('filters mission evidence and map state without hiding selected live positions', () => {
    const scope = createParticipationScope({
      participants: [participant({ traccar_device_id: '11' })],
      membershipEvents: [],
    })
    const snapshot = {
      devices: [device('11'), device('99')],
      positions: [position('11'), position('99')],
      breadcrumbs: [position('11'), position('99')],
      rawBreadcrumbsForPersistence: [position('11'), position('99')],
    }

    expect(scope.filterSnapshot(snapshot)).toMatchObject({
      devices: [{ device_id: '11' }],
      positions: [{ device_id: '11' }],
      breadcrumbs: [{ device_id: '11' }],
      rawBreadcrumbsForPersistence: [{ device_id: '11' }],
    })
  })

  it('keeps a selected participant current position visible when its fix predates selection', () => {
    const scope = createParticipationScope({
      participants: [participant({
        traccar_device_id: '11',
        effective_from: '2026-08-20T14:00:00.000Z',
        added_at: '2026-08-20T14:00:00.000Z',
      })],
      membershipEvents: [],
    })
    const staleCurrentPosition = position('11', '2026-08-20T13:47:00.000Z')

    expect(scope.filterSnapshot({
      devices: [device('11')],
      positions: [staleCurrentPosition],
      breadcrumbs: [staleCurrentPosition],
      rawBreadcrumbsForPersistence: [staleCurrentPosition],
    }, '2026-08-20T14:00:00.000Z')).toMatchObject({
      devices: [{ device_id: '11' }],
      positions: [{ device_id: '11', timestamp: '2026-08-20T13:47:00.000Z' }],
      breadcrumbs: [],
      rawBreadcrumbsForPersistence: [],
    })
  })

  it('keeps a newly observed group member current position visible without backdating evidence', () => {
    const scope = createParticipationScope({
      participants: [participant({
        id: 'participant-group', kind: 'group', traccar_device_id: null,
        mission_team_id: 'team-101', effective_from: '2026-08-20T08:00:00.000Z',
      })],
      membershipEvents: [membership({
        traccar_device_id: '12', change: 'member', observed_at: '2026-08-20T14:00:00.000Z',
      })],
    })
    const staleCurrentPosition = position('12', '2026-08-20T13:47:00.000Z')

    expect(scope.filterSnapshot({
      devices: [device('12')],
      positions: [staleCurrentPosition],
      breadcrumbs: [staleCurrentPosition],
      rawBreadcrumbsForPersistence: [staleCurrentPosition],
    }, '2026-08-20T14:00:00.000Z')).toMatchObject({
      devices: [{ device_id: '12' }],
      positions: [{ device_id: '12', timestamp: '2026-08-20T13:47:00.000Z' }],
      breadcrumbs: [],
      rawBreadcrumbsForPersistence: [],
    })
  })

  it('admits a confirmed group member through its bounded effective-from backfill window', () => {
    const scope = createParticipationScope({
      participants: [participant({
        id: 'participant-group', kind: 'group', traccar_device_id: null,
        mission_team_id: 'team-101', effective_from: '2026-08-20T09:00:00.000Z',
        added_at: '2026-08-20T11:00:00.000Z',
      })],
      membershipEvents: [membership({
        traccar_device_id: '12', observed_at: '2026-08-20T11:00:00.000Z',
      })],
      backfillCheckpoints: [checkpoint({
        traccar_device_id: '12',
        window_from: '2026-08-20T09:00:00.000Z',
        window_to: '2026-08-20T11:00:00.000Z',
      })],
    })

    expect(scope.includesAt('12', '2026-08-20T09:30:00.000Z')).toBe(true)
    expect(scope.includesAt('12', '2026-08-20T08:59:59.999Z')).toBe(false)
  })

  it('takes a removed participant off the live map at once, keeping in-window evidence [DON-374]', () => {
    const scope = createParticipationScope({
      participants: [participant({
        traccar_device_id: '11', removed_at: '2026-08-20T11:00:00.000Z',
      })],
      membershipEvents: [],
    })
    const lastAccepted = position('11', '2026-08-20T10:59:00.000Z')
    const postRemoval = position('11', '2026-08-20T11:01:00.000Z')
    const snapshot = {
      devices: [device('11')],
      positions: [lastAccepted],
      breadcrumbs: [lastAccepted, postRemoval],
      rawBreadcrumbsForPersistence: [lastAccepted, postRemoval],
    }

    // A fix from before the removal does not keep them on the map, in People
    // or in its warnings, and their trail leaves with their dot.
    expect(scope.filterSnapshot(snapshot, '2026-08-20T11:00:30.000Z')).toMatchObject({
      devices: [], positions: [], breadcrumbs: [],
    })
    // What was recorded while they took part is still mission evidence.
    expect(scope.filterEvidenceSnapshot(snapshot, '2026-08-20T11:00:30.000Z')).toMatchObject({
      devices: [{ device_id: '11' }],
      positions: [lastAccepted],
      breadcrumbs: [lastAccepted],
      rawBreadcrumbsForPersistence: [lastAccepted],
    })
  })

  it('keeps a current marker whose fix time is only ahead of a slow laptop clock [DON-349 M-06]', () => {
    // The fix falls inside the participant window but is ahead of this
    // laptop's clock. Being ahead is labelled, not treated as expired.
    const scope = createParticipationScope({
      participants: [participant({
        traccar_device_id: '11', effective_from: '2026-08-20T10:58:00.000Z',
      })],
      membershipEvents: [],
    })
    const ahead = { ...position('11', '2026-08-20T10:59:00.000Z'), device_cache_stale: true, fix_time_ahead_of_clock: true }

    expect(scope.filterSnapshot({
      devices: [device('11')], positions: [ahead], breadcrumbs: [],
    }, '2026-08-20T10:58:30.000Z').positions).toEqual([ahead])
  })

  it('uses persisted membership sequence for equal-time append ordering', () => {
    const scope = createParticipationScope({
      participants: [participant({
        id: 'participant-group', kind: 'group', traccar_device_id: null,
        mission_team_id: 'team-101', effective_from: '2026-08-20T08:00:00.000Z',
      })],
      membershipEvents: [
        membership({ id: 'z-member', change: 'member', sequence: 1 }),
        membership({ id: 'a-left', change: 'left', sequence: 2 }),
      ],
    })

    expect(scope.includesAt('12', '2026-08-20T09:00:00.000Z')).toBe(false)
  })

  it('indexes participant windows by device instead of scanning the mission roster per fix', () => {
    let participantIdentityReads = 0
    const participants = Array.from({ length: 100 }, (_, index) => new Proxy(
      participant({ id: `participant-${index}`, traccar_device_id: String(index) }),
      {
        get(target, property, receiver) {
          if (property === 'kind' || property === 'traccar_device_id') {
            participantIdentityReads += 1
          }
          return Reflect.get(target, property, receiver)
        },
      },
    ))
    const scope = createParticipationScope({ participants, membershipEvents: [] })
    participantIdentityReads = 0

    expect(scope.includesAt('99', '2026-08-20T09:30:00.000Z')).toBe(true)
    expect(participantIdentityReads).toBeLessThanOrEqual(2)
  })
})

function participant(overrides: Partial<MissionParticipant> = {}): MissionParticipant {
  return {
    id: 'participant-11', mission_id: 'mission-1', kind: 'device',
    traccar_device_id: '11', mission_team_id: null, traccar_group_id: null,
    team_name: null, provenance: 'explicit', effective_from: '2026-08-20T08:00:00.000Z',
    added_at: '2026-08-20T08:00:00.000Z', added_by: 'Coordinator',
    removed_at: null, removed_by: null, ...overrides,
  }
}

function membership(
  overrides: Partial<GroupMembershipEvent> & { readonly sequence?: number } = {},
): GroupMembershipEvent {
  return {
    id: 'membership-1', mission_id: 'mission-1', mission_team_id: 'team-101',
    traccar_device_id: '12', change: 'member', observed_at: '2026-08-20T09:00:00.000Z',
    ...overrides,
  }
}

function checkpoint(
  overrides: Partial<ParticipantBackfillCheckpoint> = {},
): ParticipantBackfillCheckpoint {
  return {
    mission_id: 'mission-1', traccar_device_id: '12',
    window_from: '2026-08-20T09:00:00.000Z',
    window_to: '2026-08-20T11:00:00.000Z',
    reconciled_until: '2026-08-20T09:00:00.000Z', completed: 0,
    updated_at: '2026-08-20T11:00:00.000Z', ...overrides,
  }
}

function device(deviceId: string) {
  return {
    device_id: deviceId, name: `Device ${deviceId}`, status: 'online' as const,
    last_seen: null, unique_id: null, category: null, group_id: null,
  }
}

function position(deviceId: string, timestamp = '2026-08-20T09:30:00.000Z') {
  return {
    id: `position-${deviceId}`, device_id: deviceId, lat: 52, lon: -9,
    altitude: null, speed: null, battery: null, accuracy: null,
    timestamp, source: null,
    data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
  }
}
