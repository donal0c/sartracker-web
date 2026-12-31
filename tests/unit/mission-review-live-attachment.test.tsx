// @vitest-environment jsdom

import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MissionReviewWorkspace } from '../../src/components/mission-review-workspace'
import { buildMissionReviewSnapshot } from '../../src/features/mission-review/mission-review-model'
import { useReviewFailureStore } from '../../src/features/mission-review/review-failure-store'
import { useMissionReviewStore } from '../../src/features/mission-review/mission-review-store'
import { useMissionReviewWorkspaceStore } from '../../src/features/mission-review/mission-review-workspace-store'
import {
  createMissionReviewRuntimeState,
  type MissionReviewController,
} from '../../src/features/mission-review/start-mission-review-runtime'
import type { Marker, Mission } from '../../src/infrastructure/mission-store/tauri-mission-store'

const MISSION: Mission = {
  id: 'mission-finished', name: 'Finished mission', status: 'finished',
  start_time: '2026-08-29T08:00:00.000Z', pause_time: null, finish_time: '2026-08-29T10:00:00.000Z',
  paused_seconds: 0, notes: null, schema_version: 13,
}
const MARKER = {
  id: 'marker-1', mission_id: MISSION.id, type: 'clue', name: 'Synthetic clue',
  lat: 52.179337, lon: -9.464944, irish_grid_e: 0, irish_grid_n: 0, confidence: null,
  created_at: '2026-08-29T08:10:00.000Z', updated_at: '2026-08-29T08:10:00.000Z',
  attachment_path: '/profile/missions/mission-finished/attachments/id-photo.jpg',
} as unknown as Marker
const OTHER_MARKER = { ...MARKER, id: 'marker-2', name: 'Other clue' } as Marker

describe('live Mission Review attachment [audit B3]', () => {
  let host: HTMLDivElement
  let root: Root
  const openExternalPath = vi.fn()
  const openReviewedMarkerAttachment = vi.fn()

  beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    openExternalPath.mockReset().mockResolvedValue(undefined)
    openReviewedMarkerAttachment.mockReset().mockResolvedValue({ retainedFolder: null })
    Object.assign(window, { sartrackerElectron: { archiveReview: { supported: false }, openExternalPath, openReviewedMarkerAttachment } })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    useMissionReviewWorkspaceStore.setState({ open: true })
    useMissionReviewStore.setState({
      ...createMissionReviewRuntimeState({
        missions: [MISSION],
        selectedMissionId: MISSION.id,
        snapshot: buildMissionReviewSnapshot({
          mission: MISSION,
          info: { schema_version: 13, database_path: '/profile/db', backup_path: '/profile/backup' },
          events: [], markers: [MARKER, OTHER_MARKER], devices: [], breadcrumbCount: 0,
          drawings: [], helicopters: [], gpxImports: [], layerMetadata: [],
        }),
      }),
      source: 'live',
      controller: { load: vi.fn().mockResolvedValue(undefined), cancelRunningReplay: vi.fn() } as unknown as MissionReviewController,
    } as never)
    await act(async () => { root.render(createElement(MissionReviewWorkspace)) })
    await click(Array.from(host.querySelectorAll('button')).find((button) => button.textContent === 'Marker Log'))
  })

  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    Reflect.deleteProperty(window, 'sartrackerElectron')
    useMissionReviewWorkspaceStore.setState({ open: false })
    useMissionReviewStore.setState(useMissionReviewStore.getInitialState())
    useReviewFailureStore.setState({ failures: [] })
  })

  it('asks for a viewing copy by identity and says edits are not saved', async () => {
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))

    expect(openExternalPath).not.toHaveBeenCalled()
    expect(openReviewedMarkerAttachment).toHaveBeenCalledWith({
      missionId: MISSION.id, markerId: MARKER.id, attachmentPath: MARKER.attachment_path,
    })
    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')?.textContent)
      .toMatch(/viewing copy.*not saved to the mission/i)
  })

  it('shows an open failure beside the marker in plain words', async () => {
    openReviewedMarkerAttachment.mockRejectedValue(new Error(
      "Error invoking remote method 'sartracker:open-reviewed-marker-attachment': Error: The saved attachment file is missing from this laptop.",
    ))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))

    expect(host.querySelector('[data-testid="mission-review-path-error"]')?.textContent)
      .toBe('The saved attachment file is missing from this laptop.')
    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')).toBeNull()
  })

  it('tells the operator where files left by another app are', async () => {
    openReviewedMarkerAttachment.mockResolvedValue({ retainedFolder: '/profile/.marker-attachment-views' })
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))
    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')?.textContent)
      .toMatch(/still on this laptop in \/profile\/\.marker-attachment-views/i)
  })

  it.each(['success', 'failure'])('never shows a late %s beside another marker', async (outcome) => {
    let settle: () => void = () => undefined
    openReviewedMarkerAttachment.mockImplementation(() => new Promise((resolve, reject) => {
      settle = () => outcome === 'success' ? resolve({ retainedFolder: null }) : reject(new Error('Late failure'))
    }))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))
    await click(Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Other clue')))
    await act(async () => { settle() })

    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')).toBeNull()
    expect(host.querySelector('[data-testid="mission-review-path-error"]')).toBeNull()

    await click(Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Synthetic clue')))
    expect(host.querySelector(`[data-testid="mission-review-path-${outcome === 'success' ? 'feedback' : 'error'}"]`)).not.toBeNull()
  })

  it('keeps another marker\'s failure on screen when an earlier open finishes late', async () => {
    let settle: () => void = () => undefined
    openReviewedMarkerAttachment
      .mockImplementationOnce(() => new Promise((resolve) => { settle = () => resolve({ retainedFolder: null }) }))
      .mockRejectedValueOnce(new Error('Another attachment is opening. Wait a moment and try again.'))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))
    await click(Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Other clue')))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))
    await act(async () => { settle() })

    expect(host.querySelector('[data-testid="mission-review-path-error"]')?.textContent).toMatch(/another attachment is opening/i)
    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')).toBeNull()
  })

  it.each([
    ['altered', 'This attachment no longer matches the copy recorded when it was saved, so it has been altered or damaged since. SAR Tracker did not open it.', /do not rely on.*leave it where it is/iu, /open it again/iu],
    ['missing', 'The saved attachment file is missing from this laptop.', /check that the file is still there, then open it again/iu, /do not rely/iu],
  ])('gives advice that fits an %s file [DON-481]', async (_name, reason, expected, wrong) => {
    openReviewedMarkerAttachment.mockRejectedValueOnce(new Error(reason))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))
    const advice = host.querySelector('[data-testid="review-failure-advice"]')?.textContent
    expect(advice).toMatch(expected)
    expect(advice).not.toMatch(wrong)
  })

  it('keeps one marker\'s failure notice when another marker with the same file opens', async () => {
    openReviewedMarkerAttachment.mockRejectedValueOnce(new Error('The saved attachment was altered.'))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))
    await click(Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes('Other clue')))
    await click(host.querySelector('[data-testid="mission-review-marker-open-attachment"]'))

    expect(host.querySelector('[data-testid="mission-review-path-feedback"]')).not.toBeNull()
    const notices = host.querySelectorAll('[data-testid="review-failure"]')
    expect(notices).toHaveLength(1)
    expect(notices[0]?.textContent).toMatch(/altered.*marker marker-1/u)
  })

  /** Clicks one rendered control and settles its asynchronous handler. */
  async function click(element: HTMLElement | null | undefined): Promise<void> {
    if (!element) throw new Error('Expected a rendered control.')
    await act(async () => { element.click() })
  }
})
