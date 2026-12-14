/** Coordinates only. The inspection page remains the source of fix metadata. */
export type DotBlock = {
  readonly device: string
  readonly before: boolean
  readonly xy: Float64Array
}

export type DotHistoryDelta = {
  readonly blocks: readonly DotBlock[]
  readonly reused: number
  readonly beforeCount: number
  readonly count: number
}

export type DotHistoryRequest = { readonly before?: string | null; readonly count?: number }

export type DotHistory = {
  readonly blocks: readonly DotBlock[]
  readonly beforeCount: number
  readonly before: string | null
}

/**
 * Validate the complete partition before exposing it. Keep full blocks by
 * reference for incremental map updates, coalescing partial blocks so a
 * long-running mission never accumulates a feature per poll per device.
 */
export function assembleDotHistory(
  previous: DotHistory | undefined,
  delta: DotHistoryDelta | undefined,
  before: string | null,
  expected: number,
): DotHistory | undefined {
  if (!delta && expected === 0) return undefined
  if (!delta || delta.count !== expected || (delta.reused !== 0 && delta.reused !== previous?.beforeCount)) {
    throw new Error('Incomplete exact dot history.')
  }
  const blocks = delta.reused && previous ? previous.blocks.filter((block) => block.before) : []
  const tails = new Map<string, number>()
  for (const [index, block] of blocks.entries()) {
    if (block.xy.length < 4096) tails.set(block.device, index)
  }
  let count = delta.reused
  let beforeCount = delta.reused
  for (const [offset, block] of delta.blocks.entries()) {
    const { device, xy } = block
    if (!device || !ArrayBuffer.isView(xy) || xy.BYTES_PER_ELEMENT !== 8 || xy.length % 2 || !xy.length || xy.length > 4096) {
      throw new Error('Invalid exact dot block.')
    }
    for (let i = 0; i < xy.length; i += 2) {
      if (!(Math.abs(xy[i]!) <= 180 && Math.abs(xy[i + 1]!) <= 90)) throw new Error('Invalid stored dot.')
    }
    count += xy.length / 2
    if (block.before) beforeCount += xy.length / 2
    const index = tails.get(device)
    const current = index === undefined ? undefined : blocks[index]?.xy
    if (block.before && index !== undefined && current && current.length + xy.length <= 4096) {
      const merged = new Float64Array(current.length + xy.length)
      merged.set(current)
      merged.set(xy, current.length)
      blocks[index] = { ...block, xy: merged }
    } else {
      if (block.before && xy.length < 4096) tails.set(device, blocks.length)
      // Earlier/Later and backfills rebuild a partition. Reuse unchanged
      // blocks there as well, so repeated polls cannot restart a large map
      // upload from the first point each time.
      const old = !delta.reused && previous?.blocks[offset]
      blocks.push(old && old.device === device && old.before === block.before &&
        old.xy.length === xy.length && old.xy.every((value, i) => xy[i] === value) ? old : block)
    }
  }
  if (count !== expected || beforeCount !== delta.beforeCount) throw new Error('Missing exact dots.')
  return { before, beforeCount, blocks }
}
