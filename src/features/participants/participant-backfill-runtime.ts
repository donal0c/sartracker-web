import type {
  ParticipantBackfillCheckpoint,
  ParticipantHistoryLeftOutRows,
  PersistTrackingHistoryBatchInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type {
  BreadcrumbNormalizationResult,
} from '../tracking/traccar-client'
import type { CurrentPositionRejection } from '../tracking/ingest-health'
import { HISTORY_PIECE_ROW_BUDGET } from '../tracking/split-history-chunk'

/** The widest participant-history window one pass reads. */
export const BACKFILL_CHUNK_MILLISECONDS = 2 * 60 * 60 * 1_000

type ParticipantBackfillPassDependencies = {
  readonly checkpoint: ParticipantBackfillCheckpoint
  readonly getBreadcrumbsWithReport: (
    deviceId: string,
    from: Date,
    to: Date,
    signal?: AbortSignal,
  ) => Promise<BreadcrumbNormalizationResult>
  readonly recordRejections?: (
    rejections: readonly CurrentPositionRejection[],
    context: { readonly missionId: string; readonly observedAt: string },
  ) => Promise<void>
  readonly persistChunk: (input: PersistTrackingHistoryBatchInput) => Promise<unknown>
  readonly updateCheckpoint: (input: {
    readonly mission_id: string
    readonly traccar_device_id: string
    readonly window_from: string
    readonly window_to: string
    readonly reconciled_until: string
    readonly completed: boolean
  }) => Promise<unknown>
  readonly signal?: AbortSignal
  /** A narrower window after an oversized or slow reply; defaults to two hours. */
  readonly windowMs?: number
}

/**
 * Runs at most one resumable participant-history chunk, two hours unless narrowed.
 *
 * @returns the unusable rows the settled window left out, or null when none were
 */
export async function runParticipantBackfillPass(
  dependencies: ParticipantBackfillPassDependencies,
): Promise<ParticipantHistoryLeftOutRows | null> {
  const { checkpoint } = dependencies
  if (checkpoint.completed === 1) return null
  throwIfAborted(dependencies.signal)

  const from = new Date(checkpoint.reconciled_until)
  const windowTo = new Date(checkpoint.window_to)
  const to = new Date(Math.min(
    from.getTime() + Math.min(
      dependencies.windowMs ?? BACKFILL_CHUNK_MILLISECONDS,
      BACKFILL_CHUNK_MILLISECONDS,
    ),
    windowTo.getTime(),
  ))
  if (to.getTime() <= from.getTime()) {
    await dependencies.updateCheckpoint(checkpointUpdate(checkpoint, windowTo, true))
    return null
  }

  const report = await dependencies.getBreadcrumbsWithReport(
    checkpoint.traccar_device_id,
    from,
    to,
    dependencies.signal,
  )
  throwIfAborted(dependencies.signal)
  if (report.rejected.length > 0) {
    if (dependencies.recordRejections === undefined) {
      throw new Error(
        'Participant history rejected source rows without a durable evidence recorder.',
      )
    }
    // A window can hold more rejected rows than the recorder may keep in memory,
    // which it reports as lost evidence. Settle bounded pieces instead.
    const observedAt = new Date().toISOString()
    for (let start = 0; start < report.rejected.length; start += HISTORY_PIECE_ROW_BUDGET) {
      await dependencies.recordRejections(
        report.rejected.slice(start, start + HISTORY_PIECE_ROW_BUDGET),
        { missionId: checkpoint.mission_id, observedAt },
      )
      throwIfAborted(dependencies.signal)
    }
  }
  if (report.accepted.some((position) => position.timestamp_source !== 'fix')) {
    throw new Error(
      'Participant history client returned accepted evidence without authoritative fixTime provenance.',
    )
  }
  const boundedPositions = report.accepted.filter((position) => {
    const timestamp = Date.parse(position.timestamp)
    return timestamp >= from.getTime() && timestamp <= to.getTime()
  })
  const positions: PersistTrackingHistoryBatchInput['positions'] = boundedPositions.map((position) => ({
    source_position_id: position.id,
    device_id: position.device_id,
    lat: position.lat,
    lon: position.lon,
    altitude: position.altitude,
    speed: position.speed,
    battery: position.battery,
    accuracy: position.accuracy,
    source: position.source,
    timestamp: position.timestamp,
    timestamp_source: 'fix',
    data_origin: position.data_origin,
  }))
  // A 1 Hz tracker fills the chunk with 7,200 fixes, and each store call is one
  // synchronous SQLite transaction on the Electron main thread. Write bounded
  // pieces instead. Inserts are idempotent and the checkpoint moves only after
  // every piece is stored, so a failed piece retries the whole chunk [DON-313].
  let start = 0
  do {
    await dependencies.persistChunk({
      mission_id: checkpoint.mission_id,
      positions: positions.slice(start, start + HISTORY_PIECE_ROW_BUDGET),
      checkpoints: [],
    })
    throwIfAborted(dependencies.signal)
    start += HISTORY_PIECE_ROW_BUDGET
  } while (start < positions.length)
  // The cursor never comes back to this window, so what it left out is saved
  // with it. Otherwise a restart would forget why the trail has a gap.
  const rejectedCount = countNewlyRejected(report.rejected, checkpoint, from)
  const leftOut = rejectedCount === 0
    ? null
    : { rejected_count: rejectedCount, usable_count: positions.length }
  await dependencies.updateCheckpoint({
    ...checkpointUpdate(checkpoint, to, to.getTime() === windowTo.getTime()),
    ...(leftOut === null ? {} : { left_out: leftOut }),
  })
  return leftOut
}

/**
 * Counts distinct unusable rows. Reads include both edges, so a row exactly on
 * the edge shared with the window before was already counted there.
 */
function countNewlyRejected(
  rejected: readonly CurrentPositionRejection[],
  checkpoint: ParticipantBackfillCheckpoint,
  from: Date,
): number {
  const continuesEarlierWindow = from.getTime() > Date.parse(checkpoint.window_from)
  return new Set(rejected
    .filter((row) => {
      const fixTime = row.canonicalEvidence?.fix_time
      return !(continuesEarlierWindow && typeof fixTime === 'string' && Date.parse(fixTime) === from.getTime())
    })
    .map((row) => row.anomalyKey ?? row.rowIndex)).size
}

function checkpointUpdate(
  checkpoint: ParticipantBackfillCheckpoint,
  reconciledUntil: Date,
  completed: boolean,
) {
  return {
    mission_id: checkpoint.mission_id,
    traccar_device_id: checkpoint.traccar_device_id,
    window_from: checkpoint.window_from,
    window_to: checkpoint.window_to,
    reconciled_until: reconciledUntil.toISOString(),
    completed,
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DOMException('Participant backfill aborted.', 'AbortError')
}
