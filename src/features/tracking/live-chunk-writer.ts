import type {
  TrackingHistoryChunkPersistenceInput,
  TrackingHistoryChunkPersistenceResult,
  TrackingHistoryStoreAnswer,
} from './polling-manager'
import { HISTORY_PIECE_ROW_BUDGET, persistHistoryChunkInPieces } from './split-history-chunk'

/** One write waiting in the store's save queue, which more chunks may still join. */
export type JoinableHistoryWrite = {
  /** False once any other save has been queued behind this write. */
  readonly isLastQueued: () => boolean
  /** Each chunk's own answer, in the order they joined, once the write's turn has ended. */
  readonly answers: Promise<readonly Promise<TrackingHistoryStoreAnswer>[]>
}

/**
 * Queues one write for several chunks. The save queue calls `takeInputs` when
 * the write's turn comes, never before this returns, so chunks can join until then.
 */
export type PersistJoinableHistoryChunks = (
  takeInputs: () => readonly TrackingHistoryChunkPersistenceInput[],
) => JoinableHistoryWrite

type LiveChunkWriterOptions = {
  readonly persistJoined: PersistJoinableHistoryChunks | undefined
  readonly persistChunk: (
    input: TrackingHistoryChunkPersistenceInput,
  ) => Promise<TrackingHistoryChunkPersistenceResult>
  readonly yieldBetweenPieces: () => Promise<void>
}

type OpenWrite = JoinableHistoryWrite & {
  readonly inputs: TrackingHistoryChunkPersistenceInput[]
  rows: number
}

/**
 * Saves the chunks one live poll fetches, sharing transactions without holding
 * any fix back [audit P1]. A chunk joins the write at the very end of the save
 * queue, or else queues its own at once. Trackers share a transaction only
 * while the disk is busy.
 *
 * The store keeps the first fix it is given for a Traccar id, so chunks must
 * reach it in the order they were received: a write that has any other save
 * queued behind it takes no more chunks.
 */
export function createLiveChunkWriter(
  options: LiveChunkWriterOptions,
): (input: TrackingHistoryChunkPersistenceInput) => Promise<TrackingHistoryStoreAnswer> {
  let open: OpenWrite | null = null

  /** Queues a new write that others may join until its turn comes. */
  function openWrite(persistJoined: PersistJoinableHistoryChunks): OpenWrite {
    const inputs: TrackingHistoryChunkPersistenceInput[] = []
    const queued = persistJoined(() => {
      // Its turn has come: a chunk joining now would never be saved.
      if (open?.inputs === inputs) open = null
      return inputs
    })
    open = { ...queued, inputs, rows: 0 }
    return open
  }

  return async (input) => {
    const rows = input.positions.length
    // An oversized chunk is saved in pieces, yielding between them, as before.
    if (options.persistJoined === undefined || rows > HISTORY_PIECE_ROW_BUDGET) {
      return persistHistoryChunkInPieces(input, options.persistChunk, options.yieldBetweenPieces)
    }
    const write = open !== null && open.isLastQueued() && open.rows + rows <= HISTORY_PIECE_ROW_BUDGET
      ? open
      : openWrite(options.persistJoined)
    const index = write.inputs.push(input) - 1
    write.rows += rows
    return (await write.answers)[index]!
  }
}
