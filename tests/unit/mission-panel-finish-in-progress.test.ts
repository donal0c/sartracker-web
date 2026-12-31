import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { InlineDecisionDialog } from '../../src/components/inline-decision-dialog'
import { MissionControlPanel } from '../../src/components/mission-control-panel'
import { useMissionStore } from '../../src/features/mission/mission-store'
import { startMissionRuntime } from '../../src/features/mission/start-mission-runtime'
import { useParticipantStore } from '../../src/features/participants/participant-store'
import { useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { Mission, MissionStore } from '../../src/infrastructure/mission-store/tauri-mission-store'

const require = createRequire(import.meta.url)
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => MissionStore & {
    readonly prepareClose: () => Promise<void>
    readonly close: () => void
  }
}

const HISTORY_REFUSAL =
  'Mission cannot be finished while 2 participant history backfill checkpoint(s) are incomplete. Keep the mission active and retry history backfill before finishing.'

/** Real panel, view model, mission runtime and SQLite store; only the Finish fence is held open. */
describe('Mission panel while Finish is running [DON-491]', () => {
  let userDataPath: string
  let store: ReturnType<typeof createElectronMissionStore>
  let mission: Mission
  let root: Root | null = null
  let host: HTMLDivElement
  let release: () => void
  let refuse: (error: Error) => void

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    userDataPath = mkdtempSync(path.join(os.tmpdir(), 'sartracker-finish-in-progress-'))
    store = createElectronMissionStore({ userDataPath })
    const controller = await startMissionRuntime({
      missionStore: store,
      applyRuntime: (runtime) => useMissionStore.setState(runtime),
      runMissionFinish: async (_missionId, finish) => {
        await new Promise<void>((resolve, reject) => { release = resolve; refuse = reject })
        return finish()
      },
    })
    useMissionStore.setState({ controller })
    mission = await controller.startMission({ name: 'Slow finish' })
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    act(() => root?.render(React.createElement(MissionControlPanel)))
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="mission-finish-btn"]')!.click())
  })

  afterEach(async () => {
    act(() => root?.unmount())
    root = null
    document.body.replaceChildren()
    useMissionStore.setState(useMissionStore.getInitialState(), true)
    useParticipantStore.setState(useParticipantStore.getInitialState(), true)
    useTrackingStore.setState(useTrackingStore.getInitialState(), true)
    await store.prepareClose()
    store.close()
    rmSync(userDataPath, { force: true, recursive: true })
    vi.unstubAllGlobals()
  })

  it('cannot be cancelled or escaped, says it is finishing, and closes once the mission is saved as finished', async () => {
    await act(async () => button('Confirm Finish').click())

    expect(dialog()?.textContent).toContain('Finishing…')
    expect(button('Cancel').disabled).toBe(true)
    expect(document.activeElement).toBe(dialog())
    act(() => button('Cancel').click())
    pressEscape(document.body)
    pressEscape(dialog()!)
    expect(dialog()).not.toBeNull()
    expect((await store.getMission(mission.id)).status).toBe('active')

    await act(async () => release())
    await act(async () => vi.waitFor(() => expect(useMissionStore.getState().phase).toBe('idle')))
    expect((await store.getMission(mission.id)).status).toBe('finished')
    expect(dialog()).toBeNull()
  })

  it.each([
    ['earlier tracks are still loading', HISTORY_REFUSAL, /Can't finish yet/u, true],
    ['another reason', 'Mission cannot be finished while a GPX import is unsettled.', /GPX import is unsettled/u, false],
  ])('can be dismissed again after Finish is refused because of %s', async (_case, refusal, shown, offersRetry) => {
    await act(async () => button('Confirm Finish').click())
    await act(async () => refuse(new Error(refusal)))

    expect(dialog()?.textContent).toMatch(shown)
    expect(dialog()?.textContent).not.toContain('Finishing…')
    expect(dialog()?.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(dialog())
    expect(button('Confirm Finish').disabled).toBe(false)
    expect(button('Cancel').disabled).toBe(false)
    expect(dialog()?.querySelector('[data-testid="mission-history-retry"]') !== null).toBe(offersRetry)

    pressEscape(document.body)
    expect(dialog()).toBeNull()
    expect((await store.getMission(mission.id)).status).toBe('active')
  })

  it('leaves every other inline question dismissible', () => {
    const onCancel = vi.fn()
    act(() => root?.render(React.createElement(InlineDecisionDialog, {
      className: '', 'data-testid': 'other-question', labelledBy: 'title', onCancel, children: 'Question',
    })))
    pressEscape(document.body)
    expect(onCancel).toHaveBeenCalledOnce()
  })

  function dialog(): HTMLElement | null {
    return host.querySelector('[data-testid="mission-finish-dialog"]')
  }

  function button(label: string): HTMLButtonElement {
    const found = Array.from(dialog()?.querySelectorAll('button') ?? []).find((entry) => entry.textContent === label)
    if (found === undefined) throw new Error(`No ${label} button in the Finish question.`)
    return found
  }

  function pressEscape(target: HTMLElement): void {
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) })
  }
})
