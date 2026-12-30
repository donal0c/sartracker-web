import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

import { describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createStartupEvidenceService } = require('../../electron/startup-evidence-service.cjs') as {
  readonly createStartupEvidenceService: (options: Record<string, unknown>) => StartupEvidenceService
}

type StartupEvidenceService = {
  readonly runtimeLog: {
    readonly append: (input: Record<string, unknown>) => Promise<void>
    readonly appendDurable: (input: Record<string, unknown>) => Promise<void>
    readonly readRecent: (limit?: number) => Promise<readonly unknown[]>
    readonly readSupportEntries: (options?: Record<string, unknown>) => Promise<readonly unknown[]>
  }
  readonly crashLog: {
    readonly record: (input: Record<string, unknown>) => Promise<void>
    readonly recordDurably: (input: Record<string, unknown>) => Promise<void>
    readonly hadUncleanShutdown: () => Promise<boolean>
    readonly readRecent: (limit?: number) => Promise<readonly unknown[]>
    readonly markSessionStart: () => Promise<void>
    readonly markCleanExit: () => Promise<void>
  }
  readonly ready: Promise<void>
  readonly close: (options?: { readonly timeoutMs?: number }) => Promise<void>
  readonly terminate: () => Promise<void>
}

describe('Electron startup evidence service', () => {
  it('routes runtime and crash evidence through one utility process and drains it on close', async () => {
    const utility = createUtilityProcess()
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork: vi.fn(() => utility.child) },
      workerPath: '/app/electron/startup-evidence-worker.cjs',
      killProcess: vi.fn(),
    }) as StartupEvidenceService

    await service.ready
    await service.runtimeLog.appendDurable({ event: 'startup_failure', fields: { stage: 'boot' } })
    await service.crashLog.record({ kind: 'startupFailure', summary: 'startup fault' })
    await service.crashLog.recordDurably({ kind: 'uncaughtException', summary: 'fatal fault' })
    await service.close({ timeoutMs: 100 })

    expect(utility.messages).toEqual([
      { id: 0, type: 'initialize', userDataPath: '/profile' },
      { id: 1, type: 'runtime.appendDurable', input: { event: 'startup_failure', fields: { stage: 'boot' } } },
      { id: 2, type: 'crash.record', input: { kind: 'startupFailure', summary: 'startup fault' } },
      { id: 3, type: 'crash.recordDurable', input: { kind: 'uncaughtException', summary: 'fatal fault' } },
      { id: 4, type: 'shutdown' },
    ])
    expect(utility.child.kill).not.toHaveBeenCalled()
    expect(utility.exited).toBe(true)
  })

  it('routes the support-bundle runtime read to the utility process [DON-336]', async () => {
    const utility = createUtilityProcess()
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork: vi.fn(() => utility.child) },
      workerPath: '/app/electron/startup-evidence-worker.cjs',
      killProcess: vi.fn(),
    }) as StartupEvidenceService

    await service.ready
    await service.runtimeLog.readSupportEntries({ recentLimit: 1000, warningLimit: 500 })
    await service.close({ timeoutMs: 100 })

    expect(utility.messages).toContainEqual({
      id: 1, type: 'runtime.readSupportEntries', input: { recentLimit: 1000, warningLimit: 500 },
    })
  })

  it('terminates and reaps a utility process when a write remains pending', async () => {
    const utility = createUtilityProcess({ holdType: 'runtime.appendDurable' })
    const killProcess = vi.fn()
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork: vi.fn(() => utility.child) },
      workerPath: '/app/electron/startup-evidence-worker.cjs',
      killProcess,
    }) as StartupEvidenceService

    await service.ready
    const pendingWrite = service.runtimeLog.appendDurable({ event: 'blocked' })
    await vi.waitFor(() => expect(utility.messages).toContainEqual(
      { id: 1, type: 'runtime.appendDurable', input: { event: 'blocked' } },
    ))
    const termination = service.terminate()

    await expect(pendingWrite).rejects.toMatchObject({ code: 'ERR_SARTRACKER_EVIDENCE_WORKER' })
    await termination

    expect(utility.child.kill).toHaveBeenCalledOnce()
    expect(utility.exited).toBe(true)
    expect(killProcess).not.toHaveBeenCalled()
  })

  it('rejects readiness immediately when utility-process initialization fails', async () => {
    vi.useFakeTimers()
    try {
      const utility = createUtilityProcess({ initializationError: 'could not open evidence directory' })
      const service = createStartupEvidenceService({
        enabled: true,
        userDataPath: '/profile',
        utilityProcess: { fork: vi.fn(() => utility.child) },
        workerPath: '/app/electron/startup-evidence-worker.cjs',
      }) as StartupEvidenceService
      const readyOutcome = service.ready.then(() => 'ready', () => 'rejected')

      await vi.advanceTimersByTimeAsync(0)

      expect(await Promise.race([readyOutcome, Promise.resolve('pending')])).toBe('rejected')
      const termination = service.terminate()
      await vi.advanceTimersByTimeAsync(0)
      await termination
    } finally {
      vi.useRealTimers()
    }
  })

  it('allows utility-process readiness to use the full ten-second startup budget', async () => {
    vi.useFakeTimers()
    try {
      const utility = createUtilityProcess({ holdReady: true })
      const service = createStartupEvidenceService({
        enabled: true,
        userDataPath: '/profile',
        utilityProcess: { fork: vi.fn(() => utility.child) },
        workerPath: '/app/electron/startup-evidence-worker.cjs',
      }) as StartupEvidenceService
      const readyOutcome = service.ready.then(() => 'ready', () => 'rejected')

      await vi.advanceTimersByTimeAsync(9_999)

      expect(await Promise.race([readyOutcome, Promise.resolve('pending')])).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      expect(await Promise.race([readyOutcome, Promise.resolve('pending')])).toBe('rejected')
      const termination = service.terminate()
      await vi.advanceTimersByTimeAsync(0)
      await termination
    } finally {
      vi.useRealTimers()
    }
  })

  it('returns a failed service when the utility process cannot be forked', async () => {
    const forkError = new Error('utility process unavailable')
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork: vi.fn(() => { throw forkError }) },
    }) as StartupEvidenceService

    await expect(service.ready).rejects.toMatchObject({
      code: 'ERR_SARTRACKER_EVIDENCE_WORKER',
    })
    await expect(service.crashLog.record({ kind: 'startupFailure' })).resolves.toBeUndefined()
    await expect(service.crashLog.recordDurably({ kind: 'startupFailure' })).rejects.toMatchObject({
      code: 'ERR_SARTRACKER_EVIDENCE_WORKER',
    })
    await expect(service.runtimeLog.append({ event: 'startup_failure' })).resolves.toBeUndefined()
    await expect(service.terminate()).resolves.toBeUndefined()
  })

  it('reaps a forked utility process when initialization cannot be sent', async () => {
    const utility = createUtilityProcess()
    utility.child.postMessage.mockImplementationOnce(() => {
      throw new Error('message port closed')
    })
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork: vi.fn(() => utility.child) },
      workerPath: '/app/electron/startup-evidence-worker.cjs',
    }) as StartupEvidenceService

    await expect(service.ready).rejects.toMatchObject({
      code: 'ERR_SARTRACKER_EVIDENCE_WORKER',
    })
    await service.terminate()

    expect(utility.child.kill).toHaveBeenCalledOnce()
    expect(utility.exited).toBe(true)
  })

  it('rejects new operations after the utility process reports a failure', async () => {
    const utility = createUtilityProcess()
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork: vi.fn(() => utility.child) },
      workerPath: '/app/electron/startup-evidence-worker.cjs',
    }) as StartupEvidenceService

    await service.ready
    utility.child.emit('error', new Error('worker transport failed'))

    await expect(service.crashLog.readRecent(10)).rejects.toMatchObject({
      code: 'ERR_SARTRACKER_EVIDENCE_WORKER',
    })
    await service.terminate()
  })

  it('keeps best-effort crash records non-throwing after the helper exits unexpectedly', async () => {
    const utility = createUtilityProcess()
    const fork = vi.fn().mockReturnValueOnce(utility.child).mockReturnValue(null)
    const service = createStartupEvidenceService({
      enabled: true,
      userDataPath: '/profile',
      utilityProcess: { fork },
      workerPath: '/app/electron/startup-evidence-worker.cjs',
    }) as StartupEvidenceService

    await service.ready
    utility.child.emit('exit', 1)

    // Matches the in-process crash-log contract: record is best effort, while
    // the durable variant still reports that nothing was saved.
    await expect(service.crashLog.record({ kind: 'render-process-gone', summary: 'oom' }))
      .resolves.toBeUndefined()
    await expect(service.crashLog.recordDurably({ kind: 'uncaughtException', summary: 'fault' }))
      .rejects.toMatchObject({ code: 'ERR_SARTRACKER_EVIDENCE_WORKER' })
  })

  it('restarts once after confirmed exit, marks the gap and never replays uncertain writes', async () => {
    const original = createUtilityProcess({ holdType: 'crash.recordDurable' })
    const replacement = createUtilityProcess()
    const fork = vi.fn().mockReturnValueOnce(original.child).mockReturnValueOnce(replacement.child)
    const onInterruption = vi.fn()
    const service = createStartupEvidenceService({
      enabled: true, userDataPath: '/profile', utilityProcess: { fork }, onInterruption,
    })
    await service.ready
    const ambiguous = service.crashLog.recordDurably({ kind: 'uncertain' })
    await Promise.resolve()
    expect(original.messages.at(-1)?.type).toBe('crash.recordDurable')
    original.child.emit('error', new Error('private data'))
    expect(fork).toHaveBeenCalledOnce()
    await expect(ambiguous).rejects.toMatchObject({ code: 'ERR_SARTRACKER_EVIDENCE_WORKER' })
    await expect(service.crashLog.markCleanExit()).rejects.toThrow()
    await vi.waitFor(() => expect(onInterruption.mock.calls).toEqual([['recovered']]))
    expect(original.exited).toBe(true)
    original.child.emit('exit', 1)
    original.child.emit('error', new Error('late error'))
    const writes = [
      service.runtimeLog.append({ event: 'after' }),
      service.crashLog.record({ kind: 'after' }),
      service.crashLog.recordDurably({ kind: 'mandatory' }),
    ]
    await Promise.resolve()
    original.child.emit('message', { id: 4, ok: false })
    await Promise.all(writes)
    expect(replacement.messages).toEqual([
      { id: 0, type: 'initialize', userDataPath: '/profile' },
      { id: 1, type: 'runtime.appendDurable', input: { level: 'warn', event: 'diagnostic_logging_interrupted' } },
      { id: 2, type: 'runtime.append', input: { event: 'after' } },
      { id: 3, type: 'crash.record', input: { kind: 'after' } },
      { id: 4, type: 'crash.recordDurable', input: { kind: 'mandatory' } },
    ])
    replacement.child.emit('exit', 0)
    replacement.child.emit('exit', 0)
    await expect(service.runtimeLog.appendDurable({ event: 'lost' })).rejects.toThrow()
    await service.close()
    expect(fork).toHaveBeenCalledTimes(2)
    expect(onInterruption.mock.calls).toEqual([['recovered'], ['unavailable']])
  })

  it('does not announce recovery if the replacement exits as it acknowledges the gap', async () => {
    const original = createUtilityProcess()
    const replacement = createUtilityProcess()
    replacement.child.on('message', ({ id }) => {
      if (id === 1) queueMicrotask(() => replacement.child.emit('exit', 1))
    })
    const fork = vi.fn().mockReturnValueOnce(original.child).mockReturnValueOnce(replacement.child)
    const onInterruption = vi.fn()
    const service = createStartupEvidenceService({
      enabled: true, userDataPath: '/profile', utilityProcess: { fork }, onInterruption,
    })
    await service.ready
    original.child.emit('exit', 1)
    await vi.waitFor(() => expect(onInterruption).toHaveBeenCalledOnce())
    expect(onInterruption.mock.calls).toEqual([['unavailable']])
    await service.close()
  })

  it('bounds recovery when the new writer cannot confirm its first write', async () => {
    vi.useFakeTimers()
    try {
      const original = createUtilityProcess()
      const replacement = createUtilityProcess({ holdType: 'runtime.appendDurable' })
      const fork = vi.fn().mockReturnValueOnce(original.child).mockReturnValueOnce(replacement.child)
      const onInterruption = vi.fn()
      const service = createStartupEvidenceService({
        enabled: true, userDataPath: '/profile', utilityProcess: { fork }, onInterruption,
      })
      await vi.advanceTimersByTimeAsync(0)
      await service.ready
      original.child.emit('exit', 1)
      await vi.advanceTimersByTimeAsync(10)
      await expect(service.crashLog.record({ kind: 'gap' })).resolves.toBeUndefined()
      await expect(service.runtimeLog.appendDurable({ event: 'gap' })).rejects.toThrow()
      await vi.advanceTimersByTimeAsync(11_000)
      expect(onInterruption.mock.calls).toEqual([['unavailable']])
      expect(replacement.exited).toBe(true)
      await service.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses to replace an unreaped writer and keeps shutdown blocked', async () => {
    vi.useFakeTimers()
    try {
      const original = createUtilityProcess({ ignoresKill: true })
      const fork = vi.fn().mockReturnValueOnce(original.child)
      const killProcess = vi.fn()
      const onInterruption = vi.fn()
      const service = createStartupEvidenceService({
        enabled: true, userDataPath: '/profile', utilityProcess: { fork }, killProcess, onInterruption,
      })
      await vi.advanceTimersByTimeAsync(0)
      await service.ready
      original.child.emit('error', new Error('transport failed'))
      await vi.advanceTimersByTimeAsync(1_500)
      expect(killProcess).toHaveBeenCalledWith(original.child.pid, 'SIGKILL')
      expect(original.exited).toBe(false)
      expect(onInterruption.mock.calls).toEqual([['unavailable']])
      await expect(service.close()).rejects.toThrow('could not be reaped')
      expect(fork).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not launch a new writer when shutdown begins before the old writer exits', async () => {
    const original = createUtilityProcess()
    const fork = vi.fn().mockReturnValueOnce(original.child)
    const service = createStartupEvidenceService({
      enabled: true, userDataPath: '/profile', utilityProcess: { fork }, canRestart: () => false,
    })
    await service.ready
    original.child.emit('error', new Error('transport failed during shutdown'))
    await vi.waitFor(() => expect(original.exited).toBe(true))
    await service.terminate()
    expect(fork).toHaveBeenCalledOnce()
  })

  it('cancels replacement startup on close without another restart', async () => {
    const original = createUtilityProcess()
    const replacement = createUtilityProcess({ holdReady: true })
    const fork = vi.fn().mockReturnValueOnce(original.child).mockReturnValueOnce(replacement.child)
    const onInterruption = vi.fn()
    const service = createStartupEvidenceService({
      enabled: true, userDataPath: '/profile', utilityProcess: { fork }, onInterruption,
    })
    await service.ready
    original.child.emit('exit', 1)
    await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(2))
    await service.close()
    expect(replacement.exited).toBe(true)
    expect(onInterruption).not.toHaveBeenCalled()
    expect(fork).toHaveBeenCalledTimes(2)
  })

  it('escalates to SIGKILL and settles pending writes when the helper cannot be reaped', async () => {
    vi.useFakeTimers()
    try {
      const utility = createUtilityProcess({ holdType: 'crash.recordDurable', ignoresKill: true })
      const killProcess = vi.fn()
      const service = createStartupEvidenceService({
        enabled: true,
        userDataPath: '/profile',
        utilityProcess: { fork: vi.fn(() => utility.child) },
        workerPath: '/app/electron/startup-evidence-worker.cjs',
        killProcess,
      }) as StartupEvidenceService

      await vi.advanceTimersByTimeAsync(0)
      await service.ready
      const pendingWrite = service.crashLog.recordDurably({ kind: 'uncaughtException', summary: 'x' })
      const pendingOutcome = pendingWrite.then(() => 'resolved', (error) => error)
      await vi.advanceTimersByTimeAsync(0)
      const termination = service.terminate().then(() => 'reaped', (error) => error)

      await vi.advanceTimersByTimeAsync(1_500)

      expect(utility.child.kill).toHaveBeenCalledOnce()
      expect(killProcess).toHaveBeenCalledWith(2718, 'SIGKILL')
      await expect(termination).resolves.toMatchObject({
        message: 'Startup evidence utility process could not be reaped.',
      })
      await expect(pendingOutcome).resolves.toMatchObject({ code: 'ERR_SARTRACKER_EVIDENCE_WORKER' })
      expect(utility.exited).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('falls back to termination when close cannot drain a held write', async () => {
    vi.useFakeTimers()
    try {
      const utility = createUtilityProcess({ holdType: 'runtime.appendDurable', holdShutdown: true })
      const service = createStartupEvidenceService({
        enabled: true,
        userDataPath: '/profile',
        utilityProcess: { fork: vi.fn(() => utility.child) },
        workerPath: '/app/electron/startup-evidence-worker.cjs',
        killProcess: vi.fn(),
      }) as StartupEvidenceService

      await vi.advanceTimersByTimeAsync(0)
      await service.ready
      const pendingOutcome = service.runtimeLog.appendDurable({ event: 'blocked' })
        .then(() => 'resolved', () => 'rejected')
      const closing = service.close({ timeoutMs: 100 })

      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(1_000)
      await closing

      expect(utility.messages).toContainEqual({ id: 2, type: 'shutdown' })
      expect(utility.child.kill).toHaveBeenCalledOnce()
      expect(utility.exited).toBe(true)
      await expect(pendingOutcome).resolves.toBe('rejected')
    } finally {
      vi.useRealTimers()
    }
  })
})

function createUtilityProcess(options: {
  readonly holdType?: string
  readonly initializationError?: string
  readonly holdReady?: boolean
  readonly holdShutdown?: boolean
  readonly ignoresKill?: boolean
} = {}) {
  const child = new EventEmitter() as EventEmitter & {
    readonly pid: number
    readonly kill: ReturnType<typeof vi.fn>
    readonly postMessage: ReturnType<typeof vi.fn>
  }
  const messages: Record<string, unknown>[] = []
  let exited = false
  child.pid = 2718
  child.kill = vi.fn(() => {
    if (options.ignoresKill === true) return true
    setImmediate(() => {
      exited = true
      child.emit('exit', 143)
    })
    return true
  })
  child.postMessage = vi.fn((message: Record<string, unknown>) => {
    messages.push(message)
    if (message.type === 'initialize') {
      if (options.holdReady === true) return
      setImmediate(() => {
        if (options.initializationError === undefined) {
          child.emit('message', { id: 0, type: 'ready' })
        } else {
          child.emit('message', {
            id: 0,
            type: 'response',
            ok: false,
            error: { message: options.initializationError },
          })
        }
      })
      return
    }
    if (message.type === options.holdType) return
    if (message.type === 'shutdown') {
      if (options.holdShutdown === true) return
      setImmediate(() => {
        child.emit('message', { id: message.id, ok: true, value: true })
        setImmediate(() => {
          exited = true
          child.emit('exit', 0)
        })
      })
      return
    }
    setImmediate(() => child.emit('message', { id: message.id, ok: true, value: true }))
  })
  return {
    child,
    messages,
    get exited() { return exited },
  }
}
