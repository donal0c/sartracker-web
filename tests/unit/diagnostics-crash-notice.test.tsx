import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'

import type { CrashRecoveryState } from '../../src/types/electron-bridge'

const fake = vi.hoisted(() => ({
  crashState: { uncleanShutdown: true, lastCrash: null } as CrashRecoveryState,
}))
vi.mock('../../src/infrastructure/support-report/tauri-support-report-store', () => ({
  readCrashRecoveryState: async () => fake.crashState,
}))

import { DiagnosticsWorkspace } from '../../src/components/diagnostics-workspace'
import { useDiagnosticsStore } from '../../src/features/diagnostics/diagnostics-store'
import { useDiagnosticsWorkspaceStore } from '../../src/features/diagnostics/diagnostics-workspace-store'

let cleanup: (() => void) | undefined
afterEach(() => { cleanup?.() })

/** Opens Diagnostics with a stub controller and the given previous-session state. */
async function openDiagnostics(state: CrashRecoveryState) {
  fake.crashState = state
  useDiagnosticsStore.setState({ controller: { load: async () => undefined, clearFeedback: vi.fn() } as never })
  useDiagnosticsWorkspaceStore.setState({ open: true })
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => root.unmount()); host.remove() }
  await act(async () => root.render(<DiagnosticsWorkspace />))
  await act(async () => undefined)
  return document.body
}

it('filters raw report values at the clipboard boundary [DON-458]', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  try {
    useDiagnosticsStore.setState({ snapshot: {
      summaryRows: [], storageRows: [], trackingRows: [], configurationRows: [], missionOptions: [],
      repair: {}, warnings: [], supportReport: [
        'pass phrase=Dummy Tail', 'RecoveryCode: Dummy Tail', 'Cookie: sid=Dummy Tail; extra=Second',
        'Authorization: Bearer\r\n  SyntheticTail', "token: 'Dummy", '[configuration]',
        'auth: Dummy Tail', JSON.stringify({ cookie: { nested: ['Dummy Tail'] }, echo: 'Dummy Tail', retry: 3 }),
        'status: healthy',
      ].join('\n'),
    } as never })
    const body = await openDiagnostics({ uncleanShutdown: false, lastCrash: null })
    await act(async () => body.querySelector<HTMLButtonElement>('[data-testid="diagnostics-copy-report"]')!.click())
    expect(writeText).toHaveBeenCalledOnce()
    const copied = writeText.mock.calls[0]![0]
    expect(copied).not.toMatch(/Dummy|Tail|Second/)
    expect(copied).toContain('"retry":3')
    expect(copied).toContain('[configuration]')
    expect(copied).toContain('status: healthy')
  } finally {
    vi.unstubAllGlobals()
    act(() => useDiagnosticsStore.setState({ snapshot: null }))
  }
})

it('uses the agreed wording after a genuine unexpected shutdown [DON-284]', async () => {
  const body = await openDiagnostics({ uncleanShutdown: true, lastCrash: null })

  const notice = body.querySelector('[data-testid="diagnostics-crash-recovery-notice"]')
  expect(notice?.textContent).toContain(
    'SAR Tracker did not close normally last time. Saved mission data is intact; anything still being written in the last moments may be missing. Check the most recent trails and notes.',
  )
  expect(notice?.textContent).not.toMatch(/was lost/iu)
})

it('keeps the previous renderer notice without claiming the later quit failed', async () => {
  const body = await openDiagnostics({ uncleanShutdown: true, rendererRecovered: true, lastCrash: null })
  const notice = body.querySelector('[data-testid="diagnostics-crash-recovery-notice"]')
  expect(notice?.textContent).toContain('map window reopened')
  expect(notice?.textContent).not.toContain('did not close normally')
})

it('shows no shutdown notice after a clean quit [DON-284]', async () => {
  const body = await openDiagnostics({ uncleanShutdown: false, lastCrash: null })

  expect(body.querySelector('[data-testid="diagnostics-crash-recovery-notice"]')).toBeNull()
})
