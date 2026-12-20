import { afterEach, expect, it, vi } from 'vitest'
import { createReplayMapProjector } from '../../src/features/mission-review/project-replay-map-async'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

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
