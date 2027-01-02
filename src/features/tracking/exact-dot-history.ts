/** Position pairs with matching fix times for day selection. */
export type DotBlock = {
  readonly times?: Float64Array
  readonly device: string
  readonly before: boolean
  readonly xy: Float64Array
}

export type DotHistoryDelta = {
  readonly reuseBoth?: boolean
  readonly resume?: PinnedPage
  readonly blocks: readonly DotBlock[]
  readonly reused: number
  readonly beforeCount: number
  readonly count: number
  /** Changes whenever breadcrumbs are removed or put back. Absent before the first removal. */
  readonly removalRevision?: number
}

type PinnedPage = { readonly pageKey: string; readonly through: string; readonly outside: number }
export type DotHistoryRequest = { readonly before?: string | null; readonly count?: number; readonly removalRevision?: number } & Partial<PinnedPage>

export type DotHistory = {
  /** Shared only while the same mission and device selection are active. */
  readonly continuity?: object
  readonly resume?: PinnedPage | undefined
  readonly blocks: readonly DotBlock[]
  readonly beforeCount: number
  readonly before: string | null
  readonly removalRevision?: number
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
  const reusable = delta?.reuseBoth ? previous?.resume?.outside : previous?.beforeCount
  if (!delta || delta.count !== expected || (delta.reused !== 0 && delta.reused !== reusable)) {
    throw new Error('Incomplete exact dot history.')
  }
  const blocks = delta.reused && previous ? previous.blocks.filter((block) => delta.reuseBoth || block.before) : []
  // A page switch changes block offsets in the overall list. Match within
  // each device and side independently to retain the other devices' data.
  const byDevice = new Map<string, DotBlock[]>()
  const key = (block: DotBlock) => (block.before ? 'before:' : 'after:') + block.device
  if (!delta.reused && previous) {
    for (const block of previous.blocks) {
      const list = byDevice.get(key(block)) ?? []
      list.push(block)
      byDevice.set(key(block), list)
    }
  }
  const tails = new Map<string, number>()
  for (const [index, block] of blocks.entries()) {
    if (block.xy.length < 4096) tails.set(key(block), index)
  }
  let count = delta.reused
  let beforeCount = delta.reuseBoth && previous ? previous.beforeCount : delta.reused
  for (const block of delta.blocks) {
    const { device, xy, times } = block
    if (times && (!ArrayBuffer.isView(times) || times.BYTES_PER_ELEMENT !== 8 ||
      times.length * 2 !== xy.length || !times.every(Number.isFinite))) throw new Error('Invalid recorded dot times.')
    if (!device || !ArrayBuffer.isView(xy) || xy.BYTES_PER_ELEMENT !== 8 || xy.length % 2 || !xy.length || xy.length > 4096) {
      throw new Error('Invalid exact dot block.')
    }
    for (let i = 0; i < xy.length; i += 2) {
      if (!(Math.abs(xy[i]!) <= 180 && Math.abs(xy[i + 1]!) <= 90)) throw new Error('Invalid stored dot.')
    }
    count += xy.length / 2
    if (block.before) beforeCount += xy.length / 2
    const index = tails.get(key(block))
    const current = index === undefined ? undefined : blocks[index]?.xy
    const priorTimes = index === undefined ? undefined : blocks[index]?.times
    if (index !== undefined && current && current.length + xy.length <= 4096 && !!times === !!priorTimes) {
      const merged = new Float64Array(current.length + xy.length)
      merged.set(current)
      merged.set(xy, current.length)
      if (times && priorTimes) {
        const joined = new Float64Array(merged.length / 2)
        joined.set(priorTimes)
        joined.set(times, priorTimes.length)
        blocks[index] = { ...block, xy: merged, times: joined }
      } else blocks[index] = { ...block, xy: merged }
    } else {
      if (xy.length < 4096) tails.set(key(block), blocks.length)
      // Earlier/Later and backfills rebuild a partition. Reuse unchanged
      // blocks there as well, so repeated polls cannot restart a large map
      // upload from the first point each time.
      const old = byDevice.get(key(block))?.shift()
      blocks.push(old && old.device === device && old.before === block.before &&
        !!old.times === !!times && (!times || times.every((v, i) => old.times?.[i] === v)) &&
        old.xy.length === xy.length && old.xy.every((value, i) => xy[i] === value) ? old : block)
    }
  }
  if (count !== expected || beforeCount !== delta.beforeCount) throw new Error('Missing exact dots.')
  return { before, beforeCount, blocks, resume: delta.resume, continuity: previous?.continuity ?? {},
    ...(delta.removalRevision ? { removalRevision: delta.removalRevision } : {}) }
}
