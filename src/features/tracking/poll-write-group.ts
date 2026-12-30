/**
 * Collects the durable writes that one live poll makes for many devices, so
 * they share a mission-store transaction instead of committing one by one on
 * the Electron main thread [audit P1].
 *
 * Every caller still waits for its own durable outcome. Nothing is written
 * early, dropped or acknowledged before the store has answered.
 */
export type PollWriteGroup<Input, Result> = {
  /** Joins the next grouped write and settles with this input's own outcome. */
  readonly add: (input: Input) => Promise<Result>
  /** Writes now if the group has become ready; call when readiness may have changed. */
  readonly writeIfReady: () => void
  /** Writes whatever is waiting now, for example when polling stops. */
  readonly writeNow: () => void
}

type PollWriteGroupOptions<Input, Result> = {
  /** Writes one group and returns one settled outcome per input, in order. */
  readonly write: (inputs: readonly Input[]) => Promise<readonly PromiseSettledResult<Result>[]>
  /** True once no other device is about to join, given how many are waiting. */
  readonly isReady: (waitingCount: number) => boolean
  /** Longest a new group waits for others, so one slow device holds nobody back. */
  readonly maxWaitMs: () => number
  readonly setTimeout: typeof globalThis.setTimeout
  readonly clearTimeout: typeof globalThis.clearTimeout
}

type WaitingWrite<Input, Result> = {
  readonly input: Input
  readonly resolve: (result: Result) => void
  readonly reject: (reason: unknown) => void
}

/** Creates one write group; it is reusable and starts empty after every write. */
export function createPollWriteGroup<Input, Result>(
  options: PollWriteGroupOptions<Input, Result>,
): PollWriteGroup<Input, Result> {
  let waiting: WaitingWrite<Input, Result>[] = []
  let timer: ReturnType<typeof setTimeout> | null = null

  /** Writes one group and gives every caller its own outcome. */
  async function write(group: readonly WaitingWrite<Input, Result>[]): Promise<void> {
    try {
      const outcomes = await options.write(group.map(({ input }) => input))
      group.forEach(({ resolve, reject }, index) => {
        const outcome = outcomes[index]
        if (outcome?.status === 'fulfilled') resolve(outcome.value)
        else reject(outcome?.reason ?? new Error('Mission storage did not confirm this tracking write.'))
      })
    } catch (reason) {
      group.forEach(({ reject }) => reject(reason))
    }
  }

  /** Takes everything waiting and writes it as one group. */
  function writeNow(): void {
    if (timer !== null) {
      options.clearTimeout(timer)
      timer = null
    }
    if (waiting.length === 0) return
    const group = waiting
    waiting = []
    void write(group)
  }

  /** Writes a non-empty group once nobody else is about to join it. */
  function writeIfReady(): void {
    if (waiting.length > 0 && options.isReady(waiting.length)) writeNow()
  }

  return {
    add: (input) => new Promise<Result>((resolve, reject) => {
      waiting.push({ input, resolve, reject })
      writeIfReady()
      if (waiting.length > 0 && timer === null) {
        timer = options.setTimeout(writeNow, options.maxWaitMs())
      }
    }),
    writeIfReady,
    writeNow,
  }
}
