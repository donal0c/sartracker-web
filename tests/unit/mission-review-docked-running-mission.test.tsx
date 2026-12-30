// @vitest-environment jsdom

import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MissionReviewWorkspace } from '../../src/components/mission-review-workspace'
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

const { createElectronMissionStore } = createRequire(import.meta.url)(
  '../../electron/mission-store.cjs',
) as {
  readonly createElectronMissionStore: (input: { readonly userDataPath: string }) =>
    MissionStore & { readonly close: () => void }
}

const FIRST_NAME = 'First search'
const SECOND_NAME = 'Second search'
const FIRST_MARKER = 'First search clue'
const SECOND_MARKER = 'Second search clue'

describe('docked Review follows the running mission [audit B9]', { timeout: 30_000 }, () => {
  let host: HTMLDivElement
  let root: Root
  let userDataPath: string
  let store: ReturnType<typeof createElectronMissionStore>
  let missions: MissionRuntimeController
  /** Overrides the review facade's mission list; the SQLite store stays real. */
  let listMissions: () => Promise<readonly Mission[]>

  beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-docked-review-'))
    store = createElectronMissionStore({ userDataPath })
    listMissions = () => store.listMissions()
    missions = await startMissionRuntime({ missionStore: store, applyRuntime: applyMissionRuntime })
    applyMissionReviewController(await startMissionReviewRuntime({
      missionStore: { ...store, listMissions: () => listMissions() },
      layerCatalogStore: { listMetadata: async () => [] },
      applyRuntime: applyMissionReviewRuntime,
    }))
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    await act(async () => root.render(createElement(MissionReviewWorkspace)))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    useMissionReviewWorkspaceStore.setState({ open: false })
    useMissionReviewStore.setState(useMissionReviewStore.getInitialState())
    useMissionStore.setState(useMissionStore.getInitialState())
    useMapTargetStore.setState({ activeTarget: null })
    vi.restoreAllMocks()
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
    clickButton('Mission Details')
    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')).not.toBeNull()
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
      latitude: 53.02, label: SECOND_MARKER,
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
    listMissions = async () => [first]
    await act(async () => applyMissionRuntime({
      phase: 'active', currentMission: second, recoverableMission: null,
    }))
    await openReview()
    await waitUntil(() => expect(
      host.querySelector('[data-testid="mission-review-running-mission-missing"]')?.textContent,
    ).toContain(SECOND_NAME))
    expect(host.querySelector('[data-testid="mission-review-workspace"]')?.textContent)
      .not.toContain(FIRST_NAME)
  })

  it('leaves an explicit archive Review on its archived mission during a running mission', async () => {
    const first = await startMission(FIRST_NAME, FIRST_MARKER, 52.01)
    await act(async () => { await missions.finishMission() })
    const archived = (await store.listMissions()).find((mission) => mission.id === first.id)!
    await startMission(SECOND_NAME, SECOND_MARKER, 53.02)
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
        listArchiveAttachmentPage: async () => ({ entries: [], nextCursor: null, totalCount: 0 }),
      },
      layerCatalogStore: { listMetadata: async () => [] },
      applyRuntime: applyMissionReviewRuntime,
    })))
    await openReview()
    await waitForSnapshot(first.id)
    clickButton('Marker Log')
    expect(host.textContent).toContain(FIRST_MARKER)

    await clickRefresh()
    await waitUntil(() => expect(useMissionReviewStore.getState().refreshing).toBe(false))
    expect(useMissionReviewStore.getState().selectedMissionId).toBe(first.id)
    expect(host.textContent).toContain(FIRST_MARKER)
  })

  /** Starts a mission through the real runtime and saves one marker for it. */
  async function startMission(name: string, marker: string, lat: number): Promise<Mission> {
    let mission!: Mission
    await act(async () => { mission = await missions.startMission({ name }) })
    await store.upsertMarker({
      mission_id: mission.id, type: 'clue', name: marker, description: null,
      lat, lon: -9.7, irish_grid_e: 480000, irish_grid_n: 580000,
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
