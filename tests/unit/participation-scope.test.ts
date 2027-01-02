import { describe, expect, it } from 'vitest'

import { createParticipationScope, createParticipationScopePublisher } from '../../src/features/participants/participation-scope'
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
  it('keeps one rule for who took part while only backfill progress moves, and a new one when any time changes', () => {
    const publish = createParticipationScopePublisher()
    const from = '2026-08-20T08:00:00.000Z'
    const checkpoint = (window_to: string, reconciled_until: string) => ({
      traccar_device_id: '11', window_from: from, window_to, reconciled_until }) as ParticipantBackfillCheckpoint
    const people = () => [participant({ effective_from: '2026-08-20T09:00:00.000Z' }),
      participant({ id: 'team', kind: 'group', traccar_device_id: null, mission_team_id: 'team-101' })]
    const base = { participants: people(), membershipEvents: [membership({ sequence: 1 })],
      backfillCheckpoints: [checkpoint('2026-08-20T08:30:00.000Z', from)] }
    const first = publish(base).includesAt
    // Every read gives fresh rows, even when they say the same.
    expect(publish({ ...base, participants: people(),
      backfillCheckpoints: [checkpoint('2026-08-20T08:30:00.000Z', '2026-08-20T08:20:00.000Z')] }).includesAt).toBe(first)
    expect(first('11', '2026-08-20T08:45:00.000Z')).toBe(false)
    const wider = publish({ ...base, backfillCheckpoints: [checkpoint('2026-08-20T08:50:00.000Z', from)] }).includesAt
    expect(wider('11', '2026-08-20T08:45:00.000Z')).toBe(true)
    // The first start moves, which no break in a line would show.
    const earlier = publish({ ...base, participants: [participant({ effective_from: '2026-08-20T08:40:00.000Z' }), people()[1]!] }).includesAt
    expect(earlier('11', '2026-08-20T08:45:00.000Z')).toBe(true)
    const ended = publish({ ...base, participants: [participant({ removed_at: '2026-08-20T10:00:00.000Z' }), people()[1]!] }).includesAt
    expect(ended('11', '2026-08-20T10:30:00.000Z')).toBe(false)
    const left = publish({ ...base, membershipEvents: [membership({ sequence: 1 }), membership({ sequence: 2, change: 'left' })] }).includesAt
    expect(left).not.toBe(ended)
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

  describe('while the laptop clock is behind saved start times [audit B4a]', () => {
    const start = '2026-08-20T11:00:00.000Z'
    const now = '2026-08-20T10:10:00.000Z'
    const group = participant({ id: 'group', kind: 'group', traccar_device_id: null, mission_team_id: 'team-101' })

    it('shows people who are taking part, without recording anything earlier than their start', () => {
      const scope = createParticipationScope({
        participants: [participant({ effective_from: start }), { ...group, effective_from: start }],
        membershipEvents: [membership({ observed_at: start })],
      })
      const positions = [position('11', now), position('12', now), position('99', now)]
      const snapshot = { devices: [], positions, breadcrumbs: positions }
      expect(scope.filterSnapshot(snapshot, now).positions).toEqual(positions.slice(0, 2))
      expect(scope.filterEvidenceSnapshot(snapshot, now)).toMatchObject({ positions: [], breadcrumbs: [] })
      // If it is the laptop that is slow, a fix timed after the start is still evidence.
      const later = position('11', '2026-08-20T11:10:00.000Z')
      expect(scope.filterEvidenceSnapshot({ ...snapshot, positions: [later] }, now).positions).toEqual([later])
      expect(scope.waitingForClockAt(now)).toEqual([
        { deviceId: '11', from: start }, { deviceId: '12', from: start }])
      expect(scope.waitingForClockAt('2026-08-20T10:59:59.999Z')).toHaveLength(2)
      expect(scope.waitingForClockAt(start)).toEqual([])
      expect(scope.activeDeviceIdsAt(start)).toEqual(['11', '12'])
    })

    it('goes by the start chosen for someone, not by when they were added', () => {
      const scope = createParticipationScope({
        participants: [participant({ effective_from: start, added_at: '2026-08-20T11:20:00.000Z' })], membershipEvents: [],
      })
      const between = position('11', '2026-08-20T11:10:00.000Z')
      const snapshot = { devices: [], positions: [between], breadcrumbs: [] }
      expect(scope.filterEvidenceSnapshot(snapshot, now).positions).toEqual([between])
      expect(scope.waitingForClockAt(now)).toEqual([{ deviceId: '11', from: start }])
      expect(scope.waitingForClockAt(start)).toEqual([])
    })

    it('counts a group member who is shown before their joining is saved', () => {
      const scope = createParticipationScope({
        participants: [{ ...group, effective_from: start }], membershipEvents: [], observedCurrentMembers: [{ deviceId: '12', groupStart: start }],
      })
      expect(scope.operationalDeviceIdsAt(now)).toEqual(['12'])
      expect(scope.waitingForClockAt(now)).toEqual([{ deviceId: '12', from: start }])
      expect(scope.waitingForClockAt(start)).toEqual([])
    })

    it('covers people added on the fast clock when the mission start is right', () => {
      const scope = createParticipationScope({
        participants: [participant({ traccar_device_id: '10' }),
          participant({ id: 'late', effective_from: start }), group],
        membershipEvents: [membership({ observed_at: start })],
      })
      expect(scope.operationalDeviceIdsAt(now)).toEqual(['10', '11', '12'])
      expect(scope.waitingForClockAt(now).map((row) => row.deviceId)).toEqual(['11', '12'])
    })

    it('hides someone who left while it was behind, and shows them again once the roster lists them', () => {
      const input = {
        participants: [group, participant({ id: 'gone', effective_from: start, removed_at: '2026-08-20T11:05:00.000Z' })],
        membershipEvents: [membership({ observed_at: start, sequence: 1 }),
          membership({ id: 'left', change: 'left', observed_at: '2026-08-20T10:05:00.000Z', sequence: 2 })],
      }
      expect(createParticipationScope(input).operationalDeviceIdsAt(now)).toEqual([])
      const rejoined = createParticipationScope({ ...input, observedCurrentMembers: [{ deviceId: '12', groupStart: group.effective_from }] })
      expect(rejoined.operationalDeviceIdsAt(now)).toEqual(['12'])
      // Shown, but still not recorded, so the alarm has to count them.
      expect(rejoined.waitingForClockAt(now)).toEqual([{ deviceId: '12', from: start }])
    })

    it('hides someone whose second departure was never written, before and after the clock catches up', () => {
      // Joined 11:00, left 11:10, clock back, rejoined 10:30, left again 10:40.
      const input = { participants: [{ ...group, effective_from: '2026-08-20T10:00:00.000Z' }], membershipEvents: [
        membership({ observed_at: start, sequence: 1 }),
        membership({ id: 'left', change: 'left', observed_at: '2026-08-20T11:10:00.000Z', sequence: 2 }),
        membership({ id: 'back', observed_at: '2026-08-20T10:30:00.000Z', sequence: 3 }),
      ] }
      expect(createParticipationScope(input).operationalDeviceIdsAt('2026-08-20T11:20:00.000Z')).toEqual([])
      expect(createParticipationScope({ ...input, observedCurrentMembers: [{ deviceId: '12', groupStart: group.effective_from }] })
        .operationalDeviceIdsAt('2026-08-20T10:35:00.000Z')).toEqual(['12'])
    })

    it('counts someone added again until their current start, even inside an earlier period', () => {
      const scope = createParticipationScope({ membershipEvents: [], participants: [
        participant({ id: 'first', effective_from: '2026-08-20T10:00:00.000Z', removed_at: '2026-08-20T10:30:00.000Z' }),
        participant({ id: 'again', effective_from: start }),
      ] })
      for (const time of ['10:15', '10:35', '10:59']) {
        expect(scope.waitingForClockAt(`2026-08-20T${time}:00.000Z`)).toEqual([{ deviceId: '11', from: start }])
      }
      expect(scope.waitingForClockAt(start)).toEqual([])
      // What counts as evidence is unchanged.
      expect(scope.includesAt('11', '2026-08-20T10:15:00.000Z')).toBe(true)
      expect(scope.includesAt('11', '2026-08-20T10:35:00.000Z')).toBe(false)
    })

    it("counts someone back in a group until that group's start, even inside an earlier individual period", () => {
      const scope = createParticipationScope({
        participants: [
          participant({ traccar_device_id: '12', effective_from: '2026-08-20T10:00:00.000Z', removed_at: '2026-08-20T10:30:00.000Z' }),
          { ...group, effective_from: start },
        ],
        membershipEvents: [membership({ observed_at: start, sequence: 1 }),
          membership({ id: 'left', change: 'left', observed_at: '2026-08-20T11:10:00.000Z', sequence: 2 }),
          membership({ id: 'back', observed_at: '2026-08-20T10:15:00.000Z', sequence: 3 })],
        observedCurrentMembers: [{ deviceId: '12', groupStart: start }],
      })
      for (const time of ['10:15:00', '10:29:59', '10:30:00', '10:59:59']) {
        expect(scope.waitingForClockAt(`2026-08-20T${time}.000Z`)).toEqual([{ deviceId: '12', from: start }])
      }
      expect(scope.waitingForClockAt(start)).toEqual([])
      // What counts as evidence is unchanged.
      expect(scope.includesAt('12', '2026-08-20T10:15:00.000Z')).toBe(true)
      expect(scope.includesAt('12', '2026-08-20T10:30:00.000Z')).toBe(false)
    })

    it('does not count someone already covered without a break when they were added a second way', () => {
      const scope = createParticipationScope({ membershipEvents: [], participants: [
        participant({ id: 'first', effective_from: '2026-08-20T10:00:00.000Z' }),
        participant({ id: 'second', effective_from: start }),
      ] })
      expect(scope.waitingForClockAt(now)).toEqual([])
    })

    it('keeps the last known position of someone taking part during an outage', () => {
      const scope = createParticipationScope({ participants: [participant({ effective_from: start })], membershipEvents: [] })
      const prior = { ...position('11', '2026-08-20T10:05:00.000Z'), data_origin: 'cache' as const }
      const device = { device_id: '11', name: 'Radio', unique_id: null, category: null,
        status: 'unknown' as const, last_seen: prior.timestamp, suspect_contact: true as const }
      expect(scope.filterSnapshot({ devices: [device], positions: [prior], breadcrumbs: [] }, now))
        .toMatchObject({ devices: [{ last_seen: prior.timestamp }], positions: [prior] })
    })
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
