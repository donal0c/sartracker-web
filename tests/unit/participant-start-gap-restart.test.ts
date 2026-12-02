import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

import { afterEach, describe, expect, it } from 'vitest'

import { startParticipantRuntime } from '../../src/features/participants/start-participant-runtime'
import type { ParticipantRuntimeState } from '../../src/features/participants/participant-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => RealStore
}

type RealStore = Parameters<typeof startParticipantRuntime>[0]['participantStore'] & {
  readonly createMission: (input: { readonly name: string; readonly start_time: string }) => Promise<{ readonly id: string }>
  readonly listMissionEvents: (missionId: string) => Promise<readonly { readonly event_type: string; readonly details_json: string }[]>
  readonly prepareClose: () => Promise<void>
  readonly close: () => void
}

const HILL = { group_id: '101', name: 'Hill Team', parent_group_id: null }
let directory: string | null = null
const open: RealStore[] = []

afterEach(async () => {
  for (const store of open.splice(0)) {
    await store.prepareClose()
    store.close()
  }
  if (directory !== null) await rm(directory, { recursive: true, force: true })
  directory = null
})

/** Opens the real SQLite mission store in the test directory. */
function openStore(): RealStore {
  const store = createElectronMissionStore({ userDataPath: directory! })
  open.push(store)
  return store
}

/** Starts the real participant runtime on a store, recording what it publishes. */
async function runtimeOn(store: RealStore) {
  const states: ParticipantRuntimeState[] = []
  const runtime = await startParticipantRuntime({ participantStore: store, applyRuntime: (state) => states.push(state) })
  return { runtime, latest: () => states.at(-1)! }
}

describe('a group skipped at Start stays visible across a restart until acknowledged [DON-402]', () => {
  it('derives the notice from the saved audit, and records the acknowledgement as an audited event', async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'sartracker-start-gap-'))
    const first = openStore()
    const mission = await first.createMission({ name: 'Skipped Group Mission', start_time: '2026-12-02T09:00:00.000Z' })
    // A selection saved with a skipped group, as earlier builds of this
    // branch recorded it. Start now freezes its selection, so it no longer
    // skips groups, but a saved skip must still be shown until acknowledged.
    await first.selectMissionParticipants({
      mission_id: mission.id,
      groups: [],
      devices: [{ traccar_device_id: '2' }],
      selected_by: 'Mission coordinator',
      skipped_groups: [{ traccar_group_id: HILL.group_id, name: 'Hill Team', reason: 'not_on_tracking_server' }],
    })
    const before = await runtimeOn(first)
    await before.runtime.refreshMission(mission.id)
    expect(before.latest().enrolmentNotice).toContain("'Hill Team' was not added")

    // Restart: a new store and runtime on the same database.
    await first.prepareClose()
    first.close()
    open.splice(open.indexOf(first), 1)
    const second = openStore()
    const after = await runtimeOn(second)
    await after.runtime.refreshMission(mission.id)

    expect(after.latest().participants.map((participant) => participant.traccar_device_id)).toEqual(['2'])
    expect(after.latest().enrolmentNotice).toBe(
      "The mission started, but 'Hill Team' was not added: it was no longer on the tracking server. "
        + "Everyone else ticked was added. To add its people, open Participants, choose Change who's taking part, add them one by one, and pick Mission start so their earlier positions are fetched.",
    )

    await after.runtime.dismissEnrolmentNotice()
    expect(after.latest().enrolmentNotice).toBeNull()
    const acknowledgement = (await second.listMissionEvents(mission.id))
      .find((event) => event.event_type === 'participants_skip_acknowledged')
    expect(JSON.parse(acknowledgement!.details_json)).toMatchObject({
      acknowledged_by: 'Mission coordinator',
      skipped_group_ids: ['101'],
    })

    // A second restart keeps it acknowledged.
    await second.prepareClose()
    second.close()
    open.splice(open.indexOf(second), 1)
    const third = openStore()
    const later = await runtimeOn(third)
    await later.runtime.refreshMission(mission.id)
    expect(later.latest().enrolmentNotice).toBeNull()
  })
})
