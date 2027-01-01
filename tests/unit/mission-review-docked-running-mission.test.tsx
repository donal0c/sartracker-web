// @vitest-environment jsdom

import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { act, createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RuntimeSafetyBanner } from '../../src/App'
import { MissionReviewWorkspace } from '../../src/components/mission-review-workspace'
import { useReviewFailureStore } from '../../src/features/mission-review/review-failure-store'
import { formatDublinDateTimeLocal } from '../../src/features/mission-review/dublin-local-time'
import { useMapTargetStore } from '../../src/features/map/map-target-store'
import {
  applyMissionReviewController,
  applyMissionReviewRuntime,
  useMissionReviewStore,
} from '../../src/features/mission-review/mission-review-store'
import { useMissionReviewWorkspaceStore } from '../../src/features/mission-review/mission-review-workspace-store'
import { startMissionReviewRuntime } from '../../src/features/mission-review/start-mission-review-runtime'
import { applyMissionRuntime, useMissionStore } from '../../src/features/mission/mission-store'
import {
  startMissionRuntime,
  type MissionRuntimeController,
} from '../../src/features/mission/start-mission-runtime'
import type { ArchiveReviewPublicSession } from '../../src/infrastructure/archive-review/archive-review-types'
import type { Mission, MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

// The Replay map needs WebGL; the reconstructed evidence beside it is what these tests read.
vi.mock('../../src/features/mission-review/replay-map-view', () => ({ ReplayMapView: () => null }))

const { createElectronMissionStore } = createRequire(import.meta.url)(
  '../../electron/mission-store.cjs',
) as {
  readonly createElectronMissionStore: (input: { readonly userDataPath: string }) =>
    MissionStore & { readonly close: () => void }
}

/** One real click, and two in the same turn of the event loop. */
const singleClick = HTMLElement.prototype.click
function doubleClick(this: HTMLElement): void {
  singleClick.call(this)
  singleClick.call(this)
}

const FIRST_NAME = 'First search'
const SECOND_NAME = 'Second search'
const FIRST_MARKER = 'First search clue'
const SECOND_MARKER = 'Second search clue'
const FIRST_AREA = 'First search area'
const SECOND_AREA = 'Second search area'

describe('docked Review follows the running mission [audit B9]', { timeout: 30_000 }, () => {
  let host: HTMLDivElement
  let root: Root
  let userDataPath: string
  let store: ReturnType<typeof createElectronMissionStore>
  let missions: MissionRuntimeController
  /** Overrides the review facade's mission list; the SQLite store stays real. */
  let listMissions: () => Promise<readonly Mission[]>
  /** Delays or observes single store calls; each default goes straight to SQLite. */
  let upsertSearchPass: MissionStore['upsertSearchPass']
  let upsertSearchAssignment: MissionStore['upsertSearchAssignment']
  let readMissionReview: MissionStore['readMissionReview']
  let readMissionReplay: MissionStore['readMissionReplay']
  let readMissionReplayTrackChunk: MissionStore['readMissionReplayTrackChunk']
  let readMissionReplayFilterPage: MissionStore['readMissionReplayFilterPage']
  let cancelMissionReplay: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-docked-review-'))
    store = createElectronMissionStore({ userDataPath })
    listMissions = () => store.listMissions()
    upsertSearchPass = store.upsertSearchPass
    upsertSearchAssignment = store.upsertSearchAssignment
    readMissionReview = store.readMissionReview
    readMissionReplay = store.readMissionReplay
    readMissionReplayTrackChunk = store.readMissionReplayTrackChunk
    readMissionReplayFilterPage = store.readMissionReplayFilterPage
    cancelMissionReplay = vi.fn(async (requestId: string) => await store.cancelMissionReplay!(requestId))
    missions = await startMissionRuntime({ missionStore: store, applyRuntime: applyMissionRuntime })
    await startLiveReview()
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => root.render(createElement(Fragment, null,
      createElement(RuntimeSafetyBanner, { browserTestingMode: false }),
      createElement(MissionReviewWorkspace))))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    useMissionReviewWorkspaceStore.setState({ open: false })
    useMissionReviewStore.setState(useMissionReviewStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
    useMapTargetStore.setState({ activeTarget: null })
    useReviewFailureStore.setState({ failures: [] })
    vi.restoreAllMocks()
    // A Replay map worker exits after its answer arrives, so join it as an app quit does.
    await store.prepareClose()
    store.close()
    await rm(userDataPath, { recursive: true, force: true })
  })

  it('shows, refreshes and zooms to only the second mission started in one session', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    expect(host.textContent).toContain(FIRST_MARKER)
    vi.spyOn(window, 'open').mockReturnValue(null)
    await act(async () => findButton('Open Attachment')!.click())
    // No viewing copy is made outside the desktop app, so none may be claimed.
    expect(field('mission-review-path-feedback')?.textContent).toBe('Opened /field/52.01.jpg')
    await setOpen(false)
    await act(async () => { await missions.finishMission() })

    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await openReview()
    await waitForSnapshot(second.id)
    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')).toBeNull()
    clickButton('Marker Log')
    expect(host.textContent).toContain(SECOND_MARKER)
    expect(host.textContent).not.toContain(FIRST_MARKER)

    clickButton('Zoom')
    expect(useMapTargetStore.getState().activeTarget).toMatchObject({
      latitude: 53.02, longitude: expect.closeTo(-8.02, 6), label: SECOND_MARKER,
    })

    await clickRefresh()
    await waitUntil(() => expect(useMissionReviewStore.getState().refreshing).toBe(false))
    expect(useMissionReviewStore.getState().selectedMissionId).toBe(second.id)
    expect(host.textContent).not.toContain(FIRST_MARKER)
  })

  it('follows a mission change while Review stays open', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await store.finishMission(first.id)
    const second = await store.createMission({ name: SECOND_NAME })
    await openReview()
    await waitForSnapshot(first.id)

    await act(async () => applyMissionRuntime({
      phase: 'active', currentMission: second, recoverableMission: null,
    }))
    await waitForSnapshot(second.id)
  })

  it('hides the earlier mission while the running one loads or fails, and Refresh recovers', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    await setOpen(false)
    await act(async () => { await missions.finishMission() })
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)

    let failRead!: (error: Error) => void
    listMissions = () => new Promise((_resolve, reject) => { failRead = reject })
    await openReview()
    expect(host.textContent).not.toContain(FIRST_MARKER)
    expect(host.textContent).toContain('Loading mission review')

    await act(async () => failRead(new Error('Mission list unavailable.')))
    expect(host.textContent).not.toContain(FIRST_MARKER)
    expect(findButton('Zoom')).toBeUndefined()
    expect(host.querySelector('[data-testid="mission-review-error"]')?.textContent)
      .toContain('Mission list unavailable.')

    listMissions = () => store.listMissions()
    await clickRefresh()
    await waitForSnapshot(second.id)
    expect(host.textContent).toContain(SECOND_MARKER)
  })

  it('says plainly when the running mission is missing instead of showing another', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await store.finishMission(first.id)
    const second = await store.createMission({ name: SECOND_NAME })
    listMissions = async () => [{ ...first, storage_state: 'archived' }]
    const readReview = vi.fn(store.readMissionReview)
    readMissionReview = readReview
    await act(async () => applyMissionRuntime({
      phase: 'active', currentMission: second, recoverableMission: null,
    }))
    await openReview()
    await waitUntil(() => expect(
      host.querySelector('[data-testid="mission-review-running-mission-missing"]')?.textContent,
    ).toContain(SECOND_NAME))
    expect(host.querySelector('[data-testid="mission-review-workspace"]')?.textContent)
      .not.toContain(FIRST_NAME)
    expect(host.querySelector('[data-testid="mission-review-error"]')).toBeNull()

    // A live-stored earlier mission must not be read in its place either.
    listMissions = async () => [first]
    await clickRefresh()
    await waitUntil(() => expect(useMissionReviewStore.getState().loading).toBe(false))
    expect(host.querySelector('[data-testid="mission-review-running-mission-missing"]')).not.toBeNull()
    expect(readReview).not.toHaveBeenCalled()

    listMissions = () => store.listMissions()
    await clickRefresh()
    await waitForSnapshot(second.id)
  })

  it('records a search pass for the paused second mission only, with its own audit history', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await addSearchArea(first, FIRST_AREA)
    await openReview()
    await waitForSnapshot(first.id)
    await setOpen(false)
    await act(async () => { await missions.finishMission() })
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await addSearchArea(second, SECOND_AREA)
    await act(async () => { await missions.pauseMission() })
    expect(useMissionStore.getState().phase).toBe('paused')

    await openReview()
    await waitForSnapshot(second.id)
    await openSearchPasses()
    expect(host.textContent).toContain(SECOND_AREA)
    expect(host.textContent).not.toContain(FIRST_AREA)
    await recordAssignment()
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
    await submitPass()
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.passes).toHaveLength(1))

    expect(await store.listSearchPasses!(second.id)).toMatchObject([
      { mission_id: second.id, outcome: 'partial', coordinator_name: 'Coordinator One' },
    ])
    expect(await store.listSearchPasses!(first.id)).toEqual([])
    expect(await auditTypes(second.id)).toEqual(expect.arrayContaining([
      'search_assignment_created', 'search_pass_created',
    ]))
    expect(await auditTypes(first.id)).not.toContain('search_pass_created')

    clickButton('Mission Details')
    expect(host.querySelector('[data-testid="mission-review-workspace"]')?.textContent).toContain(SECOND_NAME)
    expect(host.querySelector('[data-testid="mission-review-workspace"]')?.textContent).not.toContain(FIRST_NAME)
    expect(host.querySelector('[data-testid="mission-review-event-log"]')?.textContent)
      .toContain('search_pass_created')
  })

  it('drops a late Replay answer for the earlier mission and replays only the running one', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Replay')
    const firstReplay = deferred<void>()
    readMissionReplay = async (...input) => {
      const result = await store.readMissionReplay!(...input)
      await firstReplay.promise
      return result
    }
    await seekReplayNow()
    expect(useMissionReviewStore.getState().replay.loading).toBe(true)
    await setOpen(false)
    await act(async () => { await missions.finishMission() })
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await openReview()
    await waitForSnapshot(second.id)
    expect(cancelMissionReplay).toHaveBeenCalledTimes(1)
    await act(async () => firstReplay.resolve())
    expect(useMissionReviewStore.getState().replay.result).toBeNull()

    readMissionReplay = store.readMissionReplay
    await seekReplayNow()
    await waitUntil(() => expect(useMissionReviewStore.getState().replay.result?.missionId).toBe(second.id))
    const replayText = host.querySelector('[data-testid="mission-replay-workspace"]')?.textContent
    expect(replayText).toContain(SECOND_MARKER)
    expect(replayText).not.toContain(FIRST_MARKER)
  })

  it('loads the running mission when an earlier save completes during the load', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await addSearchArea(first, FIRST_AREA)
    await openReview()
    await waitForSnapshot(first.id)
    await openSearchPasses()
    await recordAssignment()
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
    const saveGate = deferred<void>()
    upsertSearchPass = async (input) => {
      const saved = await store.upsertSearchPass!(input)
      await saveGate.promise
      return saved
    }
    await submitPass()
    await setOpen(false)
    await act(async () => { await missions.finishMission() })
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await addSearchArea(second, SECOND_AREA)

    const loadGate = deferred<void>()
    readMissionReview = async (...input) => {
      const review = await store.readMissionReview(...input)
      await loadGate.promise
      return review
    }
    await openReview()
    await act(async () => saveGate.resolve())
    await act(async () => loadGate.resolve())
    await waitForSnapshot(second.id)

    upsertSearchPass = store.upsertSearchPass
    await waitUntil(() => expect(host.textContent).toContain(SECOND_AREA))
    await recordAssignment()
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
    await submitPass()
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.passes).toHaveLength(1))
    expect(await store.listSearchPasses!(second.id)).toMatchObject([{ mission_id: second.id }])
    expect(await store.listSearchPasses!(first.id)).toMatchObject([{ mission_id: first.id }])
    expect(useReviewFailureStore.getState().failures).toEqual([])
  })

  it.each(['pass', 'assignment'] as const)(
    'keeps a failed %s save visible, naming its mission, after Review closed and another began',
    async (kind) => {
      const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
      await addSearchArea(first, FIRST_AREA)
      await openReview()
      await waitForSnapshot(first.id)
      await openSearchPasses()
      const saveGate = deferred<void>()
      if (kind === 'pass') {
        await recordAssignment()
        await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
        upsertSearchPass = async (input) => {
          await saveGate.promise
          return await store.upsertSearchPass!(input)
        }
        await submitPass()
      } else {
        upsertSearchAssignment = async (input) => {
          await saveGate.promise
          return await store.upsertSearchAssignment!(input)
        }
        await recordAssignment()
      }
      await setOpen(false)
      await act(async () => { await missions.finishMission() })
      const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)

      // The real store refuses a record for the mission that has now finished.
      await act(async () => saveGate.resolve())
      await waitUntil(() => expect(strip()?.textContent).toContain(`not recorded for ${FIRST_NAME}`))
      expect(strip()?.getAttribute('role')).toBe('alert')

      await openReview()
      await waitForSnapshot(second.id)
      expect(notices()).toEqual([expect.stringContaining(`not recorded for ${FIRST_NAME}`)])
      expect(notices()[0]).toContain(FIRST_AREA)
      expect(notices()[0]).toContain('Coordinator One')
      clickButton('Dismiss')
      expect(notices()).toEqual([])
      expect(strip()).toBeNull()
    },
  )

  it('shows a failed save outside the form at once and clears it only when the same entry is recorded', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await addSearchArea(first, FIRST_AREA)
    await openReview()
    await waitForSnapshot(first.id)
    await openSearchPasses()
    upsertSearchAssignment = async () => { throw new Error('Disk is full.') }
    await recordAssignment()
    await waitUntil(() => expect(field('search-operation-error')?.textContent).toBe('Disk is full.'))
    expect(notices()).toHaveLength(1)

    // The same entry failing again updates its notice rather than adding another.
    upsertSearchAssignment = async () => { throw new Error('Disk is still full.') }
    await press('search-assignment-record')
    await waitUntil(() => expect(notices()).toEqual([expect.stringContaining('Disk is still full.')]))
    clickButton('Marker Log')
    expect(notices()).toHaveLength(1)

    // A retry that finishes after its form has gone still clears the notice.
    await openSearchPasses()
    const saveGate = deferred<void>()
    upsertSearchAssignment = async (input) => {
      await saveGate.promise
      return await store.upsertSearchAssignment!(input)
    }
    await recordAssignment()
    clickButton('Marker Log')
    expect(notices()).toHaveLength(1)
    await act(async () => saveGate.resolve())
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
    expect(notices()).toEqual([])
  })

  describe.each(['pass', 'assignment'] as const)('one press records one %s [DON-492]', (kind) => {
    const button = kind === 'pass' ? 'search-pass-record' : 'search-assignment-record'
    let mission: Mission
    /** Runs before (or instead of) the real SQLite write; the store call itself is never replaced. */
    let aroundWrite: (write: () => Promise<unknown>) => Promise<unknown>
    let writes: number

    beforeEach(async () => {
      mission = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
      await addSearchArea(mission, FIRST_AREA)
      if (kind === 'pass') {
        const [area] = await store.listSearchAreas!(mission.id)
        const [outing] = await store.listOutings!(mission.id)
        await store.upsertSearchAssignment!({
          mission_id: mission.id, search_area_id: area!.id, outing_id: outing!.id,
          team_id: 'Team One', participant_ids: [], updated_by: 'Coordinator One',
        })
      }
      writes = 0
      aroundWrite = (write) => write()
      const observe = <T, >(write: () => Promise<T>): Promise<T> => {
        writes += 1
        return aroundWrite(write) as Promise<T>
      }
      if (kind === 'pass') upsertSearchPass = (input) => observe(() => store.upsertSearchPass!(input))
      else upsertSearchAssignment = (input) => observe(() => store.upsertSearchAssignment!(input))
      await openReview()
      await waitForSnapshot(mission.id)
      await openSearchPasses()
    })

    /** Fills the whole form and presses Record. */
    async function record(): Promise<void> {
      if (kind === 'assignment') return await recordAssignment()
      const { areas, outings } = useMissionReviewStore.getState().searchOperations
      fill('search-operation-area', areas[0]!.id)
      fill('search-operation-outing', outings[0]!.id)
      fill('search-operation-coordinator', 'Coordinator One')
      await submitPass()
    }

    async function stored() {
      return kind === 'pass'
        ? await store.listSearchPasses!(mission.id)
        : await store.listSearchAssignments!(mission.id)
    }

    /** The first save is over and the form accepts input again. */
    async function waitForForm(): Promise<void> {
      await waitUntil(() => expect(field(button)?.closest('fieldset')?.disabled).toBe(false))
    }

    it('stores one record for a double-click during a slow save, then allows a separate one', async () => {
      const gate = deferred<void>()
      aroundWrite = async (write) => { await gate.promise; return await write() }
      // Both clicks land before React can redraw, so a disabled button alone would not stop the second.
      HTMLElement.prototype.click = doubleClick
      try {
        await record()
      } finally {
        HTMLElement.prototype.click = singleClick
      }
      expect(writes).toBe(1)
      expect(field(button)?.closest('fieldset')?.disabled).toBe(true)
      expect(field('search-operation-saving')?.textContent).toContain(`Saving the ${kind}`)
      await act(async () => field(button)!.click())
      expect(writes).toBe(1)

      await act(async () => gate.resolve())
      await waitForForm()
      expect(await stored()).toHaveLength(1)
      expect(field('search-operation-saving')).toBeNull()
      expect(field('search-operation-feedback')).not.toBeNull()

      // The same area searched again is a second record, even with identical entries.
      await press(button)
      await waitForForm()
      const records = await stored()
      expect(records).toHaveLength(2)
      expect(records.map((entry) => entry.version_sequence)).toEqual([1, 1])
    })

    it('keeps the entry after a failed save and stores one record when it is retried', async () => {
      // The write reached the database but its answer was lost, so Review reports a failure.
      aroundWrite = async (write) => { await write(); throw new Error('The answer was lost.') }
      await record()
      await waitUntil(() => expect(field('search-operation-error')?.textContent).toBe('The answer was lost.'))
      await waitForForm()
      expect((field('search-operation-coordinator') as HTMLInputElement).value).toBe('Coordinator One')

      aroundWrite = (write) => write()
      await press(button)
      await waitUntil(() => expect(field('search-operation-feedback')).not.toBeNull())
      expect(writes).toBe(2)
      expect(await stored()).toMatchObject([{ version_sequence: 2 }])
      expect(notices()).toEqual([])
    })

    it('adds a separate record for the same entry once its failure notice is dismissed', async () => {
      aroundWrite = async (write) => { await write(); throw new Error('The answer was lost.') }
      await record()
      await waitUntil(() => expect(notices()).toHaveLength(1))
      await waitForForm()
      // The coordinator finds the record in Search Passes, so that attempt is settled.
      clickButton('Dismiss')
      expect(notices()).toEqual([])

      aroundWrite = (write) => write()
      await press(button)
      await waitUntil(() => expect(field('search-operation-feedback')).not.toBeNull())
      expect((await stored()).map((entry) => entry.version_sequence)).toEqual([1, 1])
    })

    it('stays locked and says so when the tab is left and reopened during a slow save', async () => {
      const gate = deferred<void>()
      aroundWrite = async (write) => { await gate.promise; return await write() }
      await record()
      clickButton('Marker Log')
      await openSearchPasses()
      expect(field('search-operation-saving')?.textContent).toContain(`Saving the ${kind}`)
      expect(field(button)?.closest('fieldset')?.disabled).toBe(true)

      await act(async () => gate.resolve())
      await waitForForm()
      expect(field('search-operation-saving')).toBeNull()
      expect(await stored()).toHaveLength(1)
    })

    it('reports the failure and unlocks the form when no record id can be made', async () => {
      const makeId = vi.spyOn(globalThis.crypto, 'randomUUID')
        .mockImplementationOnce(() => { throw new Error('No id could be made.') })
      try {
        await record()
        await waitUntil(() => expect(field('search-operation-error')?.textContent).toBe('No id could be made.'))
      } finally {
        makeId.mockRestore()
      }
      expect(notices()).toHaveLength(1)
      expect(writes).toBe(0)
      await waitForForm()

      await press(button)
      await waitUntil(() => expect(field('search-operation-feedback')).not.toBeNull())
      expect(await stored()).toHaveLength(1)
      expect(notices()).toEqual([])
    })

    it('does not overwrite an unconfirmed record when the entry is changed first', async () => {
      aroundWrite = async (write) => { await write(); throw new Error('The answer was lost.') }
      await record()
      await waitUntil(() => expect(field('search-operation-error')).not.toBeNull())
      await waitForForm()

      aroundWrite = (write) => write()
      fill(kind === 'pass' ? 'search-pass-notes' : 'search-assignment-notes', 'A different entry')
      await press(button)
      await waitUntil(() => expect(field('search-operation-feedback')).not.toBeNull())
      const records = await stored()
      expect(records.map((entry) => entry.version_sequence)).toEqual([1, 1])
      expect(records.map((entry) => entry.notes).sort()).toEqual(['A different entry', null].sort())
    })
  })

  it.each(['pass', 'assignment'] as const)(
    'keeps a failed %s when a different one is recorded next',
    async (kind) => {
      const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
      await addSearchArea(first, FIRST_AREA)
      await openReview()
      await waitForSnapshot(first.id)
      await openSearchPasses()
      let failedEntry = 'Team: Team One'
      if (kind === 'pass') {
        // The same team is assigned the same area twice, so only the assignment id tells them apart.
        await recordAssignment()
        await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
        await waitUntil(() => expect(field('search-operation-area')?.closest('fieldset')?.disabled).toBe(false))
        await press('search-assignment-record')
        await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(2))
        const [failed, recorded] = useMissionReviewStore.getState().searchOperations.assignments
        failedEntry = `Assignment: ${failed!.id}`
        upsertSearchPass = async () => { throw new Error('Disk is full.') }
        await submitPass(failed!.id)
        await waitUntil(() => expect(field('search-operation-error')).not.toBeNull())
        upsertSearchPass = store.upsertSearchPass
        await submitPass(recorded!.id)
        await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.passes).toHaveLength(1))
        expect(await store.listSearchPasses!(first.id)).toMatchObject([{ assignment_id: recorded!.id }])
      } else {
        upsertSearchAssignment = async () => { throw new Error('Disk is full.') }
        await recordAssignment()
        await waitUntil(() => expect(field('search-operation-error')).not.toBeNull())
        upsertSearchAssignment = store.upsertSearchAssignment
        await recordAssignment('Team Two')
        await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
        expect(useMissionReviewStore.getState().searchOperations.assignments[0]!.team_id).toBe('Team Two')
      }

      await setOpen(false)
      expect(strip()?.textContent).toContain(`not recorded for ${FIRST_NAME}`)
      await openReview()
      await waitForSnapshot(first.id)
      expect(notices()).toEqual([expect.stringContaining(failedEntry)])
      expect(notices()[0]).toContain(`not recorded for ${FIRST_NAME}`)
      expect(notices()[0]).toContain(`Outing: ${FIRST_AREA} outing, started `)
      const { areas } = useMissionReviewStore.getState().searchOperations
      expect(notices()[0]).toContain(`Search area: ${FIRST_AREA} (${areas[0]!.id})`)
      clickButton('Dismiss')
      expect(notices()).toEqual([])
    },
  )

  it.each(['opened', 'refused'] as const)(
    'keeps a late %s attachment result out of the running mission, and reports a refusal by mission',
    async (outcome) => {
      const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
      await openReview()
      await waitForSnapshot(first.id)
      clickButton('Marker Log')
      const opening = deferred<{ readonly retainedFolder: null }>()
      const openPath = vi.fn(() => opening.promise)
      vi.stubGlobal('sartrackerElectron', { openReviewedMarkerAttachment: openPath })
      await act(async () => findButton('Open Attachment')!.click())
      vi.unstubAllGlobals()
      expect(openPath).toHaveBeenCalledTimes(1)
      await act(async () => { await missions.finishMission() })
      const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
      await waitForSnapshot(second.id)
      await act(async () => outcome === 'opened'
        ? opening.resolve({ retainedFolder: null })
        : opening.reject(new Error('Attachment missing.')))
      for (const tab of ['Marker Log', 'Mission Details']) {
        clickButton(tab)
        expect(field('mission-review-path-feedback')).toBeNull()
        expect(field('mission-review-path-error')).toBeNull()
      }
      expect(field('mission-review-workspace')?.textContent).not.toContain('Attachment missing.')
      if (outcome === 'opened') {
        expect(notices()).toEqual([])
        return
      }
      expect(notices()).toEqual([expect.stringContaining(`File not opened for ${FIRST_NAME}`)])
      expect(notices()[0]).toContain('Attachment missing.')
      expect(notices()[0]).toContain('/field/52.01.jpg')
      clickButton('Dismiss')
      expect(notices()).toEqual([])
    },
  )

  it('reports a refused attachment in a notice and beside its button until it opens', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    const openAttachment = async (openReviewedMarkerAttachment: () => Promise<{ readonly retainedFolder: null }>) => {
      vi.stubGlobal('sartrackerElectron', { openReviewedMarkerAttachment })
      const click = act(async () => findButton('Open Attachment')!.click())
      vi.unstubAllGlobals()
      await click
    }
    const refuse = async () => { throw new Error('Attachment missing.') }
    await openAttachment(refuse)
    await openAttachment(refuse)
    expect(notices()).toEqual([expect.stringContaining('Attachment missing.')])
    expect(field('mission-review-path-error')?.textContent).toBe('Attachment missing.')
    await openAttachment(async () => ({ retainedFolder: null }))
    expect(notices()).toEqual([])
    expect(field('mission-review-path-error')).toBeNull()
  })

  it('puts the newest failure first with a pinned count, and scrolls back to it', async () => {
    await openReview()
    const report = (key: string, reason: string) => act(async () => useReviewFailureStore.getState().reportFailure({
      key, kind: 'pass', missionName: FIRST_NAME, details: ['Notes: long entry'], reason,
    }))
    await report('one', 'First refusal.')
    expect(field('review-failures-count')).toBeNull()
    const list = host.querySelector<HTMLElement>('[data-testid="review-failures-list"]')!
    list.scrollTop = 200
    await report('two', 'Second refusal.')
    expect(notices()).toEqual([
      expect.stringContaining('Second refusal.'), expect.stringContaining('First refusal.'),
    ])
    expect(list.scrollTop).toBe(0)
    expect(field('review-failures-count')?.textContent).toContain('2 failures')
    expect(list.contains(field('review-failures-count'))).toBe(false)

    // An older entry that fails again is news too.
    list.scrollTop = 200
    await report('one', 'Refused again.')
    expect(notices()).toEqual([
      expect.stringContaining('Refused again.'), expect.stringContaining('Second refusal.'),
    ])
    expect(list.scrollTop).toBe(0)

    // The second click of a double-click lands on the next notice and must not dismiss it.
    const dismiss = (detail: number) => act(() => {
      findButton('Dismiss')!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
    })
    dismiss(1)
    dismiss(2)
    expect(notices()).toEqual([expect.stringContaining('Second refusal.')])
  })

  it('keeps details and Dismiss inside Review, with only one line and nothing to press outside it', async () => {
    const report = (key: string, missionName: string) => act(async () => useReviewFailureStore.getState().reportFailure({
      key, kind: 'pass', missionName, details: ['Team: Team One'], reason: 'Disk is full.',
    }))
    await report('one', FIRST_NAME)
    // Nothing floats over the map: no text to click through, and no button to leave a second click behind.
    expect(notices()).toEqual([])
    expect(findButton('Dismiss')).toBeUndefined()
    expect(strip()?.textContent).toBe(
      `Search pass not recorded for ${FIRST_NAME}. Open Review and replay for the details.`,
    )
    expect(strip()?.querySelector('button')).toBeNull()

    await report('two', SECOND_NAME)
    expect(strip()?.textContent).toBe(
      `2 Review failures need attention. Newest: Search pass not recorded for ${SECOND_NAME}. Open Review and replay for the details.`,
    )
    await openReview()
    const panel = host.querySelector('[role="dialog"][data-map-interaction-boundary="true"]')
    expect(panel?.querySelectorAll('[data-testid="review-failure"]')).toHaveLength(2)
    expect(notices()).toHaveLength(2)
  })

  it('puts Dismiss and the advice before the long details, so neither needs scrolling [DON-529]', async () => {
    await openReview()
    await act(async () => useReviewFailureStore.getState().reportFailure({
      key: 'one', kind: 'pass', missionName: FIRST_NAME, details: ['Notes: long entry'], reason: 'Disk is full.',
    }))
    const text = host.querySelector('[data-testid="review-failure"]')!.textContent!
    const order = ['not recorded for', 'Dismiss', 'Disk is full.', 'Check Search Passes', 'Notes: long entry']
      .map((part) => text.indexOf(part))
    expect(order).not.toContain(-1)
    expect(order).toEqual([...order].sort((left, right) => left - right))
    // The full instruction stays, in full.
    expect(field('review-failure-advice')?.textContent).toBe(
      'Keep a note of these details. Check Search Passes for that mission before entering them again. If the record is there, dismiss this notice before recording another search with the same details.',
    )
  })

  it('shows failed pass times exactly as entered, fractions of a second included', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await addSearchArea(first, FIRST_AREA)
    await openReview()
    await waitForSnapshot(first.id)
    await openSearchPasses()
    await recordAssignment()
    await waitUntil(() => expect(useMissionReviewStore.getState().searchOperations.assignments).toHaveLength(1))
    upsertSearchPass = async () => { throw new Error('Disk is full.') }
    const startedLocal = `${localMinute(-6)}:30.751`
    await submitPass(undefined, startedLocal)
    await waitUntil(() => expect(notices()).toHaveLength(1))
    expect(notices()[0]).toContain(`Time: ${startedLocal.replace('T', ' ')} (Europe/Dublin) to `)
  })

  it('moves an open full-width Review from a finished mission to the one that starts', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await act(async () => { await missions.finishMission() })
    expect(useMissionStore.getState().phase).toBe('idle')
    await openReview()
    await waitForSnapshot(first.id)
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await waitForSnapshot(second.id)
    clickButton('Marker Log')
    expect(host.textContent).not.toContain(FIRST_MARKER)
  })

  it('refuses to Zoom from a mission that is not running, says why, and leaves the live map alone [DON-475]', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await act(async () => { await missions.finishMission() })
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    expect(findButton('Zoom')?.disabled).toBe(true)
    expect(field('mission-review-zoom-blocked')?.textContent).toContain(`${FIRST_NAME} is not the mission running now`)
    act(() => findButton('Zoom')!.click())
    expect(useMapTargetStore.getState().activeTarget).toBeNull()

    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await waitForSnapshot(second.id)
    await clickRefresh()
    await waitUntil(() => expect(findButton('Zoom')?.disabled).toBe(false))
    expect(field('mission-review-zoom-blocked')).toBeNull()
    // Paused is still the running mission.
    await act(async () => { await missions.pauseMission() })
    expect(findButton('Zoom')?.disabled).toBe(false)
  })

  it('clears marker filters for another mission and keeps them for the same one [DON-474]', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    fill('mission-review-marker-search', 'First')
    fill('mission-review-marker-type-filter', 'clue')
    await clickRefresh()
    await waitUntil(() => expect(useMissionReviewStore.getState().refreshing).toBe(false))
    await setOpen(false)
    await openReview()
    await waitForSnapshot(first.id)
    expect(field('mission-review-marker-search')?.value).toBe('First')
    expect(field('mission-review-marker-type-filter')?.value).toBe('clue')

    await act(async () => { await missions.finishMission() })
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    await waitForSnapshot(second.id)
    expect(field('mission-review-marker-search')?.value).toBe('')
    expect(field('mission-review-marker-type-filter')?.value).toBe('all')
    await clickRefresh()
    await waitUntil(() => expect(field('mission-review-marker-log')?.textContent).toContain(SECOND_MARKER))
  })

  it('cancels a running Replay when Review closes and says so on reopening [DON-474]', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Replay')
    const gate = deferred<void>()
    readMissionReplay = async (...input) => {
      const result = await store.readMissionReplay!(...input)
      await gate.promise
      return result
    }
    await seekReplayNow()
    // Changing tab is not leaving Review.
    clickButton('Marker Log')
    clickButton('Replay')
    expect(cancelMissionReplay).not.toHaveBeenCalled()

    await setOpen(false)
    expect(cancelMissionReplay).toHaveBeenCalledTimes(1)
    expect(useMissionReviewStore.getState().replay).toMatchObject({ loading: false, result: null })
    await act(async () => gate.resolve())
    expect(useMissionReviewStore.getState().replay.result).toBeNull()

    await openReview()
    await waitForSnapshot(first.id)
    expect(field('mission-replay-error')?.textContent).toMatch(/left unfinished because Review closed/u)
    readMissionReplay = store.readMissionReplay
    await seekReplayNow()
    await waitUntil(() => expect(useMissionReviewStore.getState().replay.result?.missionId).toBe(first.id))
    expect(field('mission-replay-error')).toBeNull()

    // A finished Replay is evidence already read, so closing keeps it.
    await waitUntil(() => expect(useMissionReviewStore.getState().replay.mapEvidence?.status).not.toBe('loading'))
    const { replay } = useMissionReviewStore.getState()
    await setOpen(false)
    expect(useMissionReviewStore.getState().replay).toBe(replay)
  })

  it('says on reopening that a Replay may still be running when it could not be cancelled [DON-474]', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Replay')
    const gate = deferred<void>()
    readMissionReplay = async (...input) => {
      const result = await store.readMissionReplay!(...input)
      await gate.promise
      return result
    }
    await seekReplayNow()
    cancelMissionReplay.mockRejectedValueOnce(new Error('cancel channel failed'))
    await setOpen(false)
    await openReview()
    await waitForSnapshot(first.id)
    expect(field('mission-replay-error')?.textContent).toMatch(/left unfinished.*may still be running/u)
    await act(async () => gate.resolve())
    expect(useMissionReviewStore.getState().replay).toMatchObject({ loading: false, result: null })
  })

  it('keeps the reason an outing search failed when Review closes after it replaced a track page [DON-474]', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Replay')
    readMissionReplay = async (...input) => ({ ...await store.readMissionReplay!(...input), nextCursor: 'next-page' })
    const trackPage = deferred<never>()
    // The map reads the same pages with its own larger limit; only the page button is held.
    readMissionReplayTrackChunk = async (input) => {
      if (input.trackLimit === 1_000) throw new Error('map page unavailable')
      return await trackPage.promise
    }
    readMissionReplayFilterPage = async () => { throw new Error('outing search failed on disk') }
    await seekReplayNow()
    await waitUntil(() => expect(useMissionReviewStore.getState().replay.mapEvidence?.status).toBe('error'))
    await press('mission-replay-load-more')
    expect(field('mission-replay-load-more')?.disabled).toBe(true)
    await press('mission-replay-outing-filter-search-apply')
    await waitUntil(() => expect(field('mission-replay-error')?.textContent).toContain('outing search failed on disk'))

    await setOpen(false)
    await openReview()
    await waitForSnapshot(first.id)
    expect(field('mission-replay-error')?.textContent).toContain('outing search failed on disk')
    expect(field('mission-replay-error')?.textContent).not.toContain('left unfinished')
    expect(field('mission-replay-load-more')?.disabled).toBe(false)
    expect(field('mission-replay-outing-filter-search-apply')?.disabled).toBe(false)
    await act(async () => trackPage.reject(new Error('late track failure')))
    expect(field('mission-replay-error')?.textContent).toContain('outing search failed on disk')
  })

  it('never says live positions are working from Review, which does not check them [DON-475]', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Replay')
    await waitUntil(() => expect(field('mission-replay-workspace')).not.toBeNull())
    expect(host.textContent).not.toMatch(/(?:stays|remain) live/iu)
    expect(field('mission-review-docked-readonly-note')?.textContent).toMatch(/does not change the live map/u)
    expect(field('mission-replay-workspace')?.textContent).toMatch(/does not check.*tracking status in the top bar/u)
  })

  it('leaves an explicit archive Review on its archived mission during a running mission', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await act(async () => { await missions.finishMission() })
    const archived = (await store.listMissions()).find((mission) => mission.id === first.id)!
    const second = await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
    // Only the read-only session wrapper is a stand-in; its evidence comes from SQLite.
    listMissions = async () => [archived]
    await act(async () => applyMissionReviewController(await startMissionReviewRuntime({
      source: 'archive',
      archiveSession: {
        sessionId: 'session-1', archiveId: 'archive-1', missionId: first.id,
        containerVersion: 2, encrypted: true, verified: true, immutable: true,
        ciphertextSha256: 'c'.repeat(64), previousArchiveId: null,
        openedAt: '2026-08-30T09:00:00.000Z',
        plaintextResidual: 'permission_restricted_session_open',
      } as ArchiveReviewPublicSession,
      missionStore: {
        ...store,
        listMissions: () => listMissions(),
        // Two retained files that share one name, as an archive can hold.
        listArchiveAttachmentPage: async () => ({
          entries: ['marker-1', 'marker-2'].map((referenceId) => ({
            attachmentPath: 'photo.jpg', referenceKind: 'marker', referenceId,
          })),
          nextCursor: null,
          totalCount: 2,
        }),
        openAttachment: async ({ referenceId }: { readonly referenceId: string }) => {
          if (referenceId === 'marker-1') throw new Error('Attachment missing.')
          return true
        },
      },
      layerCatalogStore: { listMetadata: async () => [] },
      applyRuntime: applyMissionReviewRuntime,
    })))
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    expect(host.textContent).toContain(FIRST_MARKER)
    expect(findButton('Zoom')?.disabled).toBe(true)
    expect(field('mission-review-zoom-blocked')?.textContent).toContain(`${FIRST_NAME} is not the mission running now`)

    // Opening one of two files with the same name leaves the other's refusal in place.
    await waitUntil(() => expect(field('mission-review-archived-attachment-marker-1')).not.toBeNull())
    await press('mission-review-archived-attachment-marker-1')
    await press('mission-review-archived-attachment-marker-2')
    expect(notices()).toEqual([expect.stringContaining('Attached to: marker marker-1')])

    await clickRefresh()
    await waitUntil(() => expect(useMissionReviewStore.getState().refreshing).toBe(false))
    expect(useMissionReviewStore.getState().selectedMissionId).toBe(first.id)
    expect(host.textContent).toContain(FIRST_MARKER)

    // Closing the archive starts a fresh live runtime, which binds to the running mission.
    listMissions = () => store.listMissions()
    await act(async () => { await startLiveReview() })
    await waitForSnapshot(second.id)
    expect(host.textContent).toContain(SECOND_MARKER)
    expect(host.textContent).not.toContain(FIRST_MARKER)
  })

  /** Starts live Review as the runtime bridge does at startup and after an archive closes. */
  async function startLiveReview(): Promise<void> {
    applyMissionReviewController(await startMissionReviewRuntime({
      missionStore: {
        ...store,
        listMissions: () => listMissions(),
        upsertSearchPass: (input) => upsertSearchPass!(input),
        upsertSearchAssignment: (input) => upsertSearchAssignment!(input),
        readMissionReview: (...input) => readMissionReview(...input),
        readMissionReplay: (...input) => readMissionReplay!(...input),
        readMissionReplayTrackChunk: (...input) => readMissionReplayTrackChunk!(...input),
        readMissionReplayFilterPage: (...input) => readMissionReplayFilterPage!(...input),
        cancelMissionReplay: (requestId) => cancelMissionReplay(requestId),
      },
      layerCatalogStore: { listMetadata: async () => [] },
      applyRuntime: applyMissionReviewRuntime,
    }))
  }

  /** Gives a mission the search area and outing that an assignment and a pass need. */
  async function addSearchArea(mission: Mission, name: string): Promise<void> {
    await store.createOuting!({ mission_id: mission.id, label: `${name} outing`, started_at: wholeMinute(-8) })
    await store.upsertSearchArea!({
      mission_id: mission.id, name, status: 'active',
      geometry_json: '{"type":"Polygon","coordinates":[]}', updated_by: 'Coordinator One',
    })
  }

  async function openSearchPasses(): Promise<void> {
    clickButton('Search Passes')
    await waitUntil(() => expect(field('search-operation-area')).not.toBeNull())
  }

  /** Fills the visible form and records an assignment for its only area and outing. */
  async function recordAssignment(team = 'Team One'): Promise<void> {
    const { areas, outings } = useMissionReviewStore.getState().searchOperations
    fill('search-operation-area', areas[0]!.id)
    fill('search-operation-outing', outings[0]!.id)
    fill('search-operation-coordinator', 'Coordinator One')
    fill('search-assignment-team', team)
    await press('search-assignment-record')
  }

  /** Declares a completed pass inside the outing. */
  async function submitPass(assignmentId?: string, startedLocal = localMinute(-6)): Promise<void> {
    const { assignments } = useMissionReviewStore.getState().searchOperations
    await waitUntil(() => expect(field('search-pass-assignment')?.closest('fieldset')?.disabled).toBe(false))
    fill('search-pass-assignment', assignmentId ?? assignments[0]!.id)
    fill('search-pass-start', startedLocal)
    fill('search-pass-end', localMinute(-3))
    await press('search-pass-record')
  }

  async function seekReplayNow(): Promise<void> {
    await waitUntil(() => expect(field('mission-replay-time')).not.toBeNull())
    // Replay refuses future times, and jsdom misreads fractions written without three digits.
    let now = new Date()
    while (!/\.[1-9]\d[1-9]Z$/u.test(now.toISOString())) {
      await new Promise((resolve) => setTimeout(resolve, 1))
      now = new Date()
    }
    fill('mission-replay-time', formatDublinDateTimeLocal(now.toISOString()))
    await press('mission-replay-seek')
  }

  /** An instant this many minutes from now on a whole minute. */
  function wholeMinute(offset: number): string {
    return new Date((Math.floor(Date.now() / 60_000) + offset) * 60_000).toISOString()
  }

  /** The same instant as the Dublin form fields hold it, without the zero seconds. */
  function localMinute(offset: number): string {
    return formatDublinDateTimeLocal(wholeMinute(offset)).slice(0, 16)
  }

  async function auditTypes(missionId: string): Promise<readonly string[]> {
    const review = await store.readMissionReview({ missionId, includeTelemetry: false, auditLimit: 100 })
    return review.auditEvents.map((event) => event.event_type)
  }

  /** The one-line alert under the top bar, which shows whether or not Review is open. */
  function strip(): Element | null {
    return host.querySelector('[data-testid="review-failure-banner"]')
  }

  /** The text of each failure notice shown inside Review. */
  function notices(): readonly string[] {
    return [...host.querySelectorAll('[data-testid="review-failure"]')].map((notice) => notice.textContent ?? '')
  }

  function field(testId: string): HTMLInputElement | HTMLSelectElement | null {
    return host.querySelector(`[data-testid="${testId}"]`)
  }

  /** Changes one form control the way a person does, so React sees the event. */
  function fill(testId: string, value: string): void {
    const control = field(testId)
    if (control === null) throw new Error(`Missing field ${testId}`)
    const prototype = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
    act(() => {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(control, value)
      control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    })
    expect(control.value).toBe(value)
  }

  async function press(testId: string): Promise<void> {
    const button = host.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)
    expect(button?.disabled).toBe(false)
    await act(async () => button!.click())
  }

  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((settle, fail) => { resolve = settle; reject = fail })
    return { promise, resolve, reject }
  }

  /** Starts a mission through the real runtime and saves one marker for it. */
  async function startMission(name: string, marker: string, lat: number): Promise<Mission> {
    let mission!: Mission
    await act(async () => { mission = await missions.startMission({ name, startTime: wholeMinute(-10) }) })
    await store.upsertMarker({
      mission_id: mission.id, type: 'clue', name: marker, description: null,
      lat, lon: 45 - lat, irish_grid_e: 480000, irish_grid_n: 580000,
      display_order: 0, label_size: 14, attachment_path: `/field/${lat}.jpg`,
    } as Parameters<MissionStore['upsertMarker']>[0])
    return mission
  }

  /** Changes only the workspace's open flag, as its Close and More-menu actions do. */
  async function setOpen(open: boolean): Promise<void> {
    await act(async () => useMissionReviewWorkspaceStore.setState({ open }))
  }

  async function openReview(): Promise<void> {
    await setOpen(true)
  }

  async function waitForSnapshot(missionId: string): Promise<void> {
    await waitUntil(() => {
      const { loading, error, snapshot } = useMissionReviewStore.getState()
      expect({ loading, error }).toEqual({ loading: false, error: null })
      expect(snapshot?.mission.id).toBe(missionId)
    })
  }

  /** Waits for real store reads, flushing React between attempts. */
  async function waitUntil(assertion: () => void): Promise<void> {
    await vi.waitFor(async () => {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
      assertion()
    }, { timeout: 10_000 })
  }

  async function clickRefresh(): Promise<void> {
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="mission-review-refresh"]')!.click()
    })
  }

  function findButton(label: string): HTMLButtonElement | undefined {
    return [...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === label)
  }

  function clickButton(label: string): void {
    const button = findButton(label)
    if (button === undefined) throw new Error(`Missing button ${label}`)
    act(() => button.click())
  }
})
