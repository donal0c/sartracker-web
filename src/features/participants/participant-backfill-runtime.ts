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

/** Enough edge rows to match a repeat; past this a repeat is counted again, never dropped. */
const MAX_EDGE_KEYS = 256

/**
 * The reply held rows for a device that was not asked for, so it does not show
 * that the requested device's history was supplied. The window stays open.
 */
export class ParticipantHistoryWrongDeviceError extends Error {
  override readonly name = 'ParticipantHistoryWrongDeviceError'
}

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
    readonly left_out?: ParticipantHistoryLeftOutRows
    readonly received_none?: boolean
  }) => Promise<unknown>
  readonly signal?: AbortSignal
  /** A narrower window after an oversized or slow reply; defaults to two hours. */
  readonly windowMs?: number
}

/**
 * Runs at most one resumable participant-history chunk, two hours unless narrowed.
 *
 * @returns the rows the settled window left out, whether the server sent them
 * unusable or the database refused them, or null when none were
 * @throws ParticipantHistoryWrongDeviceError when the reply also covers another device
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
  // Another device's rows are not evidence about this one, and recording a 0,0
  // among them would cut that device's trail. The refusal below reports them.
  const rejected = report.rejected.filter((row) =>
    row.deviceId === null || row.deviceId === checkpoint.traccar_device_id)
  if (report.rejected.length > 0) {
    if (dependencies.recordRejections === undefined) {
      throw new Error(
        'Participant history rejected source rows without a durable evidence recorder.',
      )
    }
    // A window can hold more rejected rows than the recorder may keep in memory,
    // which it reports as lost evidence. Settle bounded pieces instead.
    const observedAt = new Date().toISOString()
    for (let start = 0; start < rejected.length; start += HISTORY_PIECE_ROW_BUDGET) {
      await dependencies.recordRejections(
        rejected.slice(start, start + HISTORY_PIECE_ROW_BUDGET),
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
  let refusedCount = 0
  do {
    const acknowledgement = await dependencies.persistChunk({
      mission_id: checkpoint.mission_id,
      positions: positions.slice(start, start + HISTORY_PIECE_ROW_BUDGET),
      checkpoints: [],
    })
    throwIfAborted(dependencies.signal)
    refusedCount += readRefusedPositionCount(acknowledgement)
    start += HISTORY_PIECE_ROW_BUDGET
  } while (start < positions.length)
  // An unusable row for this device can be left out and reported. A row for a
  // different device means the server did not answer the question asked, so
  // nothing may be claimed about this window. Good fixes above are still kept.
  if (rejected.length < report.rejected.length) {
    throw new ParticipantHistoryWrongDeviceError(
      `Traccar answered the history request for device ${checkpoint.traccar_device_id} with another device's rows.`,
    )
  }
  // The cursor never comes back to this window, so what it left out is saved
  // with it. Otherwise a restart would forget why the trail has a gap.
  const leftOut = describeLeftOutRows(rejected, positions.length, refusedCount, from, to)
  await dependencies.updateCheckpoint({
    ...checkpointUpdate(checkpoint, to, to.getTime() === windowTo.getTime()),
    ...(leftOut === null ? {} : { left_out: leftOut }),
    // Said from the answer itself: positions already saved do not mean the server sent any [DON-472].
    ...(positions.length + report.rejected.length === 0 ? { received_none: true } : {}),
  })
  return leftOut
}

/**
 * How many positions the database refused in one saved piece, as unusable or as
 * a reused id with other contents; the good ones are still saved [DON-472].
 */
function readRefusedPositionCount(acknowledgement: unknown): number {
  if (typeof acknowledgement !== 'object' || acknowledgement === null) return 0
  const { rejectedPositionCount, sourceIdentityConflictCount } = acknowledgement as Readonly<Record<string, unknown>>
  return [rejectedPositionCount, sourceIdentityConflictCount].reduce<number>((total, count) =>
    typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? total + count : total, 0)
}

/**
 * Counts distinct unusable rows, and positions the database refused. Reads include both edges, so a row exactly on
 * a shared edge can arrive with either window or both. Its key goes with the
 * count, and the store, which knows what was counted before, settles which.
 */
function describeLeftOutRows(
  rejected: readonly CurrentPositionRejection[],
  acceptedCount: number,
  refusedCount: number,
  from: Date,
  to: Date,
): ParticipantHistoryLeftOutRows | null {
  if (rejected.length === 0 && refusedCount === 0) return null
  const keysAt = (edge: Date): readonly string[] => [...new Set(rejected.flatMap((row) => {
    const fixTime = row.canonicalEvidence?.fix_time
    return row.anomalyKey !== undefined && typeof fixTime === 'string' && Date.parse(fixTime) === edge.getTime()
      ? [row.anomalyKey]
      : []
  }))].slice(0, MAX_EDGE_KEYS)
  return {
    rejected_count: new Set(rejected.map((row) => row.anomalyKey ?? row.rowIndex)).size + refusedCount,
    usable_count: Math.max(0, acceptedCount - refusedCount),
    opening_edge_keys: keysAt(from),
    closing_edge_keys: keysAt(to),
  }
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
