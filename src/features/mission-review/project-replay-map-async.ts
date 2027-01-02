import type { MissionReplayReadResult, MissionReplayTrackRecord } from '../../infrastructure/mission-store/tauri-mission-store'
import type { ReplayProjectionLimitation } from './replay-map-projection'

export type ReplayMapProjection = {
  readonly blob: Blob
  readonly inspection?: Readonly<Record<string, Uint8Array>>
  readonly bounds: readonly [number, number, number, number] | null
  readonly limitations: readonly ReplayProjectionLimitation[]
  /** Breadcrumbs off the map at the selected time, and those only taken off afterwards. */
  readonly removed?: { readonly then: number; readonly later: number }
}

/** Feeds bounded batches to a disposable worker without blocking current-position rendering. */
export function createReplayMapProjector(isCurrent: () => boolean) {
  const worker = new Worker(new URL('./replay-map-worker.ts', import.meta.url), { type: 'module' })
  let stopped: Error | undefined
  let interrupt: ((reason: Error) => void) | undefined

  /** Failures can arrive during a store read, when there is no pending acknowledgement. */
  function stop(reason: Error): void {
    if (stopped) return
    stopped = reason
    interrupt?.(reason)
    worker.onerror = worker.onmessageerror = null
    worker.terminate()
  }
  worker.onerror = worker.onmessageerror = () => stop(new Error('Replay map worker failed. Re-seek the selected time.'))

  /** Preserve the first failure and never send to a terminated worker. */
  function checkActive(): void {
    if (stopped) throw stopped
    if (!isCurrent()) throw new Error('Replay map request was superseded.')
  }
  /** Waits for each worker acknowledgement before admitting another batch. */
  const send = (message: unknown, finish = false): Promise<ReplayMapProjection | null> => new Promise((resolve, reject) => {
    const cancellation = setInterval(() => {
      if (!isCurrent()) { cleanup(); reject(new Error('Replay map request was superseded.')) }
    }, 50)
    const timeout = setTimeout(() => { cleanup(); reject(new Error('Replay map worker timed out. Re-seek the selected time.')) }, 30_000)
    /** Releases every wait handle on acknowledgement, cancellation, or failure. */
    function cleanup(): void { clearInterval(cancellation); clearTimeout(timeout); worker.onmessage = null; interrupt = undefined }
    interrupt = (reason) => { cleanup(); reject(reason) }
    worker.onmessage = (event: MessageEvent<ReplayMapProjection & { ready?: boolean; error?: string }>) => {
      cleanup()
      if (!event.data) reject(new Error('Replay map worker returned invalid evidence.'))
      else if (event.data.error) reject(new Error(event.data.error))
      else if (!finish && event.data.ready === true) resolve(null)
      else if (finish && event.data.blob instanceof Blob
        && (event.data.inspection === undefined || (event.data.inspection !== null && typeof event.data.inspection === 'object'
          && Object.values(event.data.inspection).every((batch) => batch instanceof Uint8Array && batch.byteLength > 0)))
        && (event.data.removed === undefined || (Number.isSafeInteger(event.data.removed?.then) && Number.isSafeInteger(event.data.removed.later)))
        && Array.isArray(event.data.limitations)
        && event.data.limitations.every((entry) => entry && typeof entry.evidenceId === 'string'
          && typeof entry.message === 'string' && ['object_not_projected', 'track_not_projected', 'conflicting_positions'].includes(entry.code)) && (event.data.bounds === null ||
        (Array.isArray(event.data.bounds) && event.data.bounds.length === 4 && event.data.bounds.every(Number.isFinite)))) resolve(event.data)
      else reject(new Error('Replay map worker returned invalid evidence.'))
    }
    try { worker.postMessage(message) } catch (error) { cleanup(); reject(error) }
  })
  /** Do not admit another page until the worker has encoded this page. */
  async function addTracks(tracks: readonly MissionReplayTrackRecord[]): Promise<void> {
    checkActive()
    for (let offset = 0; offset < tracks.length; offset += 500) {
      await send({ tracks: tracks.slice(offset, offset + 500) })
      checkActive()
    }
  }
  /** Only request the final collection after the loader verifies all evidence. */
  async function finish(objects: MissionReplayReadResult['objects']): Promise<ReplayMapProjection> {
    for (const object of objects) {
      checkActive()
      await send({ objects: [object] })
    }
    checkActive()
    const result = await send({ finish: true }, true)
    if (result === null) throw new Error('Replay map worker did not return evidence.')
    return result
  }
  return { addTracks, finish, checkActive, dispose: () => stop(new Error('Replay map request was superseded.')) }
}
