import { afterEach, describe, expect, it, vi } from 'vitest'

import { installAppRuntimeTeardown } from '../../src/features/runtime/install-app-runtime-teardown'
import { applyTrackingStatus, useTrackingStore } from '../../src/features/tracking/tracking-store'
import type { TrackingConnectionStatus } from '../../src/features/tracking/tracking-types'
import { describeTrackingHeadline } from '../../src/features/workspace/tracking-headline'

const ONLINE: TrackingConnectionStatus = {
  mode: 'online', consecutiveFailures: 0, recovered: false, lastSuccessAt: '2026-08-22T10:00:00.000Z', warning: null, warningCodes: [],
}
const initialTrackingState = useTrackingStore.getInitialState()

/** The top-bar headline for the status now published, with nothing else wrong. */
function publishedHeadline(phase: 'active' | 'paused') {
  return describeTrackingHeadline({
    status: useTrackingStore.getState().status, phase, positions: [], ingestRejected: 0, evidenceState: 'healthy',
    evidenceLossAcknowledged: false, conflictCount: 0, stationaryCount: 0, notedCount: 0,
    coverage: { status: 'inactive' }, hiddenLocationCount: 0, allLocationsHidden: false, mapUpdateFailed: false,
  })
}

afterEach(() => { useTrackingStore.setState(initialTrackingState, true) })

describe('app runtime teardown bridge', () => {
  it('waits for runtime bootstrap and disposal before acknowledging main-process teardown', async () => {
    let listener: ((input: { readonly requestId: string; readonly reason: string }) => void) | undefined
    let finishBootstrap: (() => void) | undefined
    const bootstrapPromise = new Promise<void>((resolve) => {
      finishBootstrap = resolve
    })
    const disposeAppRuntime = vi.fn(async () => undefined)
    const acknowledge = vi.fn()
    const bridge = {
      onAppRuntimeTeardownRequested: vi.fn((nextListener) => {
        listener = nextListener
        return vi.fn()
      }),
      acknowledgeAppRuntimeTeardown: acknowledge,
    }

    installAppRuntimeTeardown({ bridge, bootstrapPromise, disposeAppRuntime })
    listener?.({ requestId: 'request-1', reason: 'app_quit' })
    await Promise.resolve()
    expect(disposeAppRuntime).not.toHaveBeenCalled()
    expect(acknowledge).not.toHaveBeenCalled()

    finishBootstrap?.()
    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledOnce())
    expect(disposeAppRuntime).toHaveBeenCalledOnce()
    expect(acknowledge).toHaveBeenCalledWith({ requestId: 'request-1', ok: true })
  })

  it('returns a negative acknowledgement when runtime cleanup fails', async () => {
    let listener: ((input: { readonly requestId: string; readonly reason: string }) => void) | undefined
    const acknowledge = vi.fn()
    installAppRuntimeTeardown({
      bridge: {
        onAppRuntimeTeardownRequested: (nextListener) => {
          listener = nextListener
          return vi.fn()
        },
        acknowledgeAppRuntimeTeardown: acknowledge,
      },
      bootstrapPromise: Promise.resolve(),
      disposeAppRuntime: vi.fn(async () => {
        throw new Error('rejection evidence drain failed')
      }),
    })

    listener?.({ requestId: 'request-2', reason: 'renderer_reload' })

    await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledOnce())
    expect(acknowledge).toHaveBeenCalledWith({ requestId: 'request-2', ok: false })
  })

  it.each(['drains', 'fails', 'never settles'])(
    'stops claiming Tracking OK as soon as shutdown starts, when disposal %s [audit B1]',
    async (outcome) => {
      let listener: ((input: { readonly requestId: string; readonly reason: string }) => void) | undefined
      const acknowledge = vi.fn()
      applyTrackingStatus(ONLINE)
      expect(publishedHeadline('active').text).toBe('Tracking OK')
      installAppRuntimeTeardown({
        bridge: {
          onAppRuntimeTeardownRequested: (nextListener) => {
            listener = nextListener
            return vi.fn()
          },
          acknowledgeAppRuntimeTeardown: acknowledge,
        },
        bootstrapPromise: Promise.resolve(),
        disposeAppRuntime: async () => {
          // The poll in flight still publishes its own result while it settles.
          applyTrackingStatus(ONLINE)
          if (outcome === 'fails') throw new Error('drain failed')
          if (outcome === 'never settles') await new Promise(() => undefined)
        },
      })

      listener?.({ requestId: 'request-3', reason: 'window_close' })
      expect(publishedHeadline('active').condition).toBe('stopped')
      if (outcome === 'never settles') await Promise.resolve()
      else await vi.waitFor(() => expect(acknowledge).toHaveBeenCalledOnce())

      for (const phase of ['active', 'paused'] as const) {
        const headline = publishedHeadline(phase)
        expect(headline).toMatchObject({ condition: 'stopped', tone: 'alert', text: 'TRACKING STOPPED' })
        expect(headline.alarm).toMatch(/not being received or recorded; close SAR Tracker and start it again/u)
      }
      expect(useTrackingStore.getState().status.lastSuccessAt).toBe(ONLINE.lastSuccessAt)
    },
  )
})
