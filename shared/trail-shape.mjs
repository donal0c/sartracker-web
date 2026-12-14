/**
 * Refine the time-continuous skeleton with a best-first Douglas–Peucker
 * split. Used only when the normal 25 m cells exceed the drawing budget.
 * Input is one validated, chronologically ordered device. Never move a fix.
 */
export function selectTrailShape(points, limit, gapMs) {
  const excess = points.length - limit
  if (excess > 0 && excess <= 32) {
    const trimmed = trimSmallPoll(points, excess, gapMs)
    if (trimmed) return trimmed
  }
  const last = points.length - 1
  const indices = [0]
  for (let i = 1; i <= last; i++) {
    const gap = points[i].ms - points[i - 1].ms > gapMs
    if (points[i].ms - points[indices.at(-1)].ms > gapMs && indices.at(-1) !== i - 1) {
      indices.push(i - 1)
    }
    if (gap || i === last) indices.push(i)
  }
  // Both sides of a silence and continuity anchors always win [DON-338].
  if (indices.length > limit) return { indices, geometryErrorBoundMetres: null }

  const weight = motionWeights(points, gapMs)
  const heap = []
  /** Queue the most significant remaining bend between these fixed ends. */
  function queue(start, end) {
    if (end <= start + 1) return
    const a = points[start]
    const b = points[end]
    const x = b.lon - a.lon
    const y = b.lat - a.lat
    const length2 = x * x + y * y
    const middle = (start + end) / 2
    let split = start + 1
    let priority = -1
    let error2 = 0
    let t = 0
    for (let i = start + 1; i < end; i++) {
      const u = points[i].lon - a.lon
      const v = points[i].lat - a.lat
      // The match on the drawn line cannot go backwards. Otherwise a
      // repeated out-and-back on the same road could report zero error.
      if (length2) t = Math.max(t, Math.min(1, (u * x + v * y) / length2))
      const distance2 = (u - t * x) ** 2 + (v - t * y) ** 2
      error2 = Math.max(error2, distance2)
      const score = distance2 * weight[i]
      if (score > priority || (score === priority && Math.abs(i - middle) < Math.abs(split - middle))) {
        priority = score
        split = i
      }
    }
    // Bound rescans even on adversarial runs with a peak at every next fix.
    if (end - start > 512 && Math.abs(split - middle) > (end - start) * 0.45) {
      split = Math.floor(middle)
    }
    let child = heap.length
    while (child > 0) {
      const parent = (child - 1) >> 1
      if (heap[parent].priority >= priority) break
      heap[child] = heap[parent]
      child = parent
    }
    heap[child] = { start, split, end, priority, error2 }
  }
  for (let i = 1; i < indices.length; i++) queue(indices[i - 1], indices[i])
  while (heap.length && indices.length < limit) {
    const { start, split, end } = heap[0]
    const tail = heap.pop()
    if (heap.length) {
      let parent = 0
      while (parent * 2 + 1 < heap.length) {
        let child = parent * 2 + 1
        if (heap[child + 1]?.priority > heap[child].priority) child++
        if (tail.priority >= heap[child].priority) break
        heap[parent] = heap[child]
        parent = child
      }
      heap[parent] = tail
    }
    indices.push(split)
    queue(start, split)
    queue(split, end)
  }
  indices.sort((a, b) => a - b)
  // Every omitted fix belongs to exactly one remaining interval. Measure
  // the unweighted maximum including stationary scatter. Use an upper
  // bound for either WGS84 degree axis, without a local latitude discount.
  let worst = 0
  for (const interval of heap) worst = Math.max(worst, interval.error2)
  return { indices, geometryErrorBoundMetres: Math.ceil(Math.sqrt(worst) * 111_700) }
}

/**
 * One normal poll needs only a few removals. Choose the smallest independent
 * deviations without building the full tree. Each candidate must preserve its
 * neighbours and the time gap rule. If they cannot fit, use the full selector.
 */
function trimSmallPoll(points, excess, gapMs) {
  const weights = motionWeights(points, gapMs)
  const candidates = []
  // Each chosen point excludes at most two other candidates.
  const count = 3 * excess
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1]
    const b = points[i + 1]
    if (b.ms - a.ms > gapMs) continue
    const x = b.lon - a.lon
    const y = b.lat - a.lat
    const u = points[i].lon - a.lon
    const v = points[i].lat - a.lat
    const length2 = x * x + y * y
    const t = length2 ? Math.max(0, Math.min(1, (u * x + v * y) / length2)) : 0
    const error2 = (u - t * x) ** 2 + (v - t * y) ** 2
    const priority = error2 * weights[i]
    if (candidates.length === count && priority >= candidates[count - 1].priority) continue
    let slot = candidates.length
    while (slot > 0 && candidates[slot - 1].priority > priority) slot--
    candidates.splice(slot, 0, { i, error2, priority })
    if (candidates.length > count) candidates.pop()
  }
  const omitted = new Set()
  let worst = 0
  for (const { i, error2 } of candidates) {
    if (omitted.has(i - 1) || omitted.has(i + 1)) continue
    omitted.add(i)
    worst = Math.max(worst, error2)
    if (omitted.size === excess) {
      const indices = []
      for (let j = 0; j < points.length; j++) if (!omitted.has(j)) indices.push(j)
      return { indices, geometryErrorBoundMetres: Math.ceil(Math.sqrt(worst) * 111_700) }
    }
  }
  return null
}

/**
 * Stationary GPS scatter can consume the whole budget before a single
 * genuine bend is kept. Prefer deviations beside sustained movement, using
 * net displacement / distance travelled in either direction. A floor keeps
 * isolated excursions eligible. This ranks points only, never edits them.
 */
function motionWeights(points, gapMs) {
  const weight = new Float64Array(points.length).fill(1)
  const path = new Float64Array(points.length)
  const span = 8
  let first = 0
  for (let i = 1; i < points.length; i++) {
    const p = points[i]
    const prev = points[i - 1]
    if (p.ms - prev.ms > gapMs) first = i
    path[i] = path[i - 1] + Math.hypot(p.lat - prev.lat, p.lon - prev.lon)
    if (i - first < span) continue
    const a = points[i - span]
    const distance = path[i] - path[i - span]
    const ratio = distance ? Math.hypot(p.lat - a.lat, p.lon - a.lon) / distance : 0
    const score = Math.max(0.25, ratio) ** 10
    weight[i] = score
    weight[i - span] = i - first < 2 * span ? score : Math.max(weight[i - span], score)
  }
  return weight
}
