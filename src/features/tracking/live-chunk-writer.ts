import type {
  TrackingHistoryChunkPersistenceInput,
  TrackingHistoryChunkPersistenceResult,
  TrackingHistoryStoreAnswer,
} from './polling-manager'
import { HISTORY_PIECE_ROW_BUDGET, persistHistoryChunkInPieces } from './split-history-chunk'

/**
 * Saves several chunks in one store transaction. The store's save queue calls
 * `takeInputs` when this write's turn comes, so chunks can join until then.
 */
export type PersistJoinableHistoryChunks = (
  takeInputs: () => readonly TrackingHistoryChunkPersistenceInput[],
) => Promise<TrackingHistoryStoreAnswer>

type LiveChunkWriterOptions = {
  readonly persistJoined: PersistJoinableHistoryChunks | undefined
  readonly persistChunk: (
    input: TrackingHistoryChunkPersistenceInput,
  ) => Promise<TrackingHistoryChunkPersistenceResult>
  readonly yieldBetweenPieces: () => Promise<void>
}

type OpenWrite = {
  readonly inputs: TrackingHistoryChunkPersistenceInput[]
  rows: number
  saved: Promise<TrackingHistoryStoreAnswer>
}

/**
 * Saves the chunks one live poll fetches, sharing transactions without holding
 * any fix back [audit P1]. A chunk joins a write that is still queued, or else
 * queues its own at once, so it never sits further back in the save queue than
 * it would alone. Trackers share a transaction only while the disk is busy.
 *
 * If a shared write fails, each of its chunks is saved on its own, so only the
 * device at fault fails, and that write records its loss.
 */
export function createLiveChunkWriter(
  options: LiveChunkWriterOptions,
): (input: TrackingHistoryChunkPersistenceInput) => Promise<TrackingHistoryStoreAnswer> {
  let open: OpenWrite | null = null

  /** Queues a new write that others may join until its turn comes. */
  function openWrite(
    first: TrackingHistoryChunkPersistenceInput,
    persistJoined: PersistJoinableHistoryChunks,
  ): OpenWrite {
    const inputs = [first]
    let closed = false
    /** Admits no more chunks, so none can join a write that has already been read. */
    const close = (): void => {
      closed = true
      if (open?.inputs === inputs) open = null
    }
    const saved = persistJoined(() => { close(); return inputs }).finally(close)
    const write = { inputs, rows: first.positions.length, saved }
    if (!closed) open = write
    return write
  }

  return async (input) => {
    const rows = input.positions.length
    // An oversized chunk is saved in pieces, yielding between them, as before.
    if (options.persistJoined === undefined || rows > HISTORY_PIECE_ROW_BUDGET) {
      return persistHistoryChunkInPieces(input, options.persistChunk, options.yieldBetweenPieces)
    }
    let write = open
    if (write !== null && write.rows + rows <= HISTORY_PIECE_ROW_BUDGET) {
      write.inputs.push(input)
      write.rows += rows
    } else {
      write = openWrite(input, options.persistJoined)
    }
    try {
      return await write.saved
    } catch {
      // The shared write logged its own failure.
      return options.persistChunk(input)
    }
  }
}
