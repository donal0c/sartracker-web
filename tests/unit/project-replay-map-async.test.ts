import { afterEach, expect, it, vi } from 'vitest'
import { createReplayMapProjector } from '../../src/features/mission-review/project-replay-map-async'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

it('disposes once, rejects the active wait and refuses further sends without advancing time [DON-428]', async () => {
  vi.useFakeTimers()
  const terminate = vi.fn()
  const postMessage = vi.fn()
  vi.stubGlobal('Worker', class { postMessage = postMessage; terminate = terminate })
  const projector = createReplayMapProjector(() => true)
  const pending = projector.finish([]).catch((error: Error) => error.message)
  projector.dispose()
  projector.dispose()
  expect(vi.getTimerCount()).toBe(0)
  expect(terminate).toHaveBeenCalledOnce()
  await expect(pending).resolves.toContain('superseded')
  await expect(projector.finish([])).rejects.toThrow('superseded')
  expect(postMessage).toHaveBeenCalledOnce()
})

it.each(['onerror', 'onmessageerror'] as const)('settles an active wait immediately on %s and keeps that failure [DON-428]', async (kind) => {
  vi.useFakeTimers()
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onerror: null as (() => void) | null, onmessageerror: null as (() => void) | null }
  vi.stubGlobal('Worker', class { constructor() { return worker } })
  const projector = createReplayMapProjector(() => true)
  const pending = projector.finish([]).catch((error: Error) => error.message)
  worker[kind]?.()
  expect(vi.getTimerCount()).toBe(0)
  await expect(pending).resolves.toContain('worker failed')
  await expect(projector.finish([])).rejects.toThrow('worker failed')
  projector.dispose()
  expect(worker.postMessage).toHaveBeenCalledOnce()
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it('rejects invalid replies instead of leaving a projection pending [DON-428]', async () => {
  vi.stubGlobal('Worker', class {
    onmessage?: (event: MessageEvent) => void
    postMessage() { this.onmessage?.(new MessageEvent('message', { data: null })) }
    terminate() {}
  })
  const projector = createReplayMapProjector(() => true)
  await expect(projector.finish([]).finally(projector.dispose)).rejects.toThrow('invalid evidence')
})

it('settles a superseded worker even while awaiting its reply', async () => {
  vi.useFakeTimers()
  const terminate = vi.fn()
  vi.stubGlobal('Worker', class { postMessage() {} terminate = terminate })
  let current = true
  const projector = createReplayMapProjector(() => current)
  const outcome = projector.finish([]).catch((error: Error) => error.message).finally(projector.dispose)
  current = false
  await vi.advanceTimersByTimeAsync(100)
  expect(terminate).toHaveBeenCalledOnce()
  await expect(outcome).resolves.toContain('superseded')
})
