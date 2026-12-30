/**
 * Counts the tile requests a map source has sent and not yet had answered
 * (DON-390). MapLibre 5.22 can have two requests out for one tile, answering
 * in any order, and announces only a tile's first request. An answer still
 * out can overwrite what the map now draws, so the map-not-updating alarm
 * must not clear while one is.
 *
 * MapLibre never settles a request it aborted, so a tile's requests stop
 * counting once the tile is aborted or unloaded: nothing they bring back is
 * drawn.
 */

type TileLoader = (tile: object) => Promise<unknown>
type TileReleaser = (tile: object) => unknown

/** The part of a MapLibre tile source this wraps. */
export type TileRequestSource = {
  loadTile?: unknown
  abortTile?: unknown
  unloadTile?: unknown
}

export type TileRequestCount = {
  /** True while any counted request has not answered. */
  readonly pending: () => boolean
  /** How many requests have been sent since counting began. */
  readonly sent: () => number
  /** Puts the source's own methods back. */
  readonly stop: () => void
}

/** Shown when the source cannot be counted, so a late tile could go unseen. */
export const UNCOUNTABLE_TILE_SOURCE_MESSAGE = 'the map tracking source cannot report tile loads'

/**
 * Starts counting a source's outstanding tile requests by wrapping its own
 * `loadTile`, `abortTile` and `unloadTile` on this instance only.
 *
 * @param source the map's tracking GeoJSON source
 * @param onSettled called after each counted request answers or fails
 * @param recovering whether to rebuild from the worker index during recovery
 * @returns the count, or null when the source has no `loadTile` to wrap
 */
export function countTileRequests(
  source: TileRequestSource,
  onSettled: () => void,
  recovering: () => boolean = () => false,
): TileRequestCount | null {
  const load = source.loadTile
  if (typeof load !== 'function') return null
  const abort = source.abortTile
  const unload = source.unloadTile
  const hadOwn = {
    loadTile: Object.prototype.hasOwnProperty.call(source, 'loadTile'),
    abortTile: Object.prototype.hasOwnProperty.call(source, 'abortTile'),
    unloadTile: Object.prototype.hasOwnProperty.call(source, 'unloadTile'),
  }
  const outstanding = new Map<object, Set<symbol>>()
  let stopped = false
  let sent = 0

  // A dropped tile's requests no longer count, so the count may now be quiet.
  const forget = (tile: object) => {
    if (outstanding.delete(tile) && !stopped) onSettled()
  }
  const settle = (tile: object, request: symbol) => {
    const requests = outstanding.get(tile)
    if (requests === undefined || !requests.delete(request)) return
    if (requests.size === 0) outstanding.delete(tile)
    if (!stopped) onSettled()
  }

  const countedLoad: TileLoader = (tile) => {
    const request = Symbol('tile request')
    sent += 1
    const requests = outstanding.get(tile) ?? new Set<symbol>()
    requests.add(request)
    outstanding.set(tile, requests)
    let answer: Promise<unknown>
    try {
      // MapLibre 5.22 GeoJSONSource.loadTile chooses load vs reload from
      // tile.actor, then immediately assigns the source actor to the tile.
      // Reload reuses a WorkerTile and cancels its pending glyph/icon reads,
      // stranding the earlier parse forever [DON-391]. A fresh load parses
      // independently. Still count BOTH replies, in either order. During
      // recovery also rebuild raw feature data: a reload can retain query
      // data from an older answer even after the drawn buckets are current.
      if ((requests.size > 1 || recovering()) && 'actor' in tile) tile.actor = undefined
      answer = Promise.resolve((load as TileLoader).call(source, tile))
    } catch (error) {
      settle(tile, request)
      throw error
    }
    // Registered before the caller's own handler, so the count is already
    // down when MapLibre fires the tile's `data` event.
    answer.then(() => settle(tile, request), () => settle(tile, request))
    return answer
  }
  source.loadTile = countedLoad
  if (typeof abort === 'function') {
    source.abortTile = ((tile) => {
      forget(tile)
      return (abort as TileReleaser).call(source, tile)
    }) satisfies TileReleaser
  }
  if (typeof unload === 'function') {
    source.unloadTile = ((tile) => {
      forget(tile)
      return (unload as TileReleaser).call(source, tile)
    }) satisfies TileReleaser
  }

  return {
    pending: () => outstanding.size > 0,
    sent: () => sent,
    stop: () => {
      stopped = true
      outstanding.clear()
      const restore = (name: keyof typeof hadOwn, original: unknown) => {
        if (hadOwn[name]) source[name] = original
        else delete source[name]
      }
      restore('loadTile', load)
      if (typeof abort === 'function') restore('abortTile', abort)
      if (typeof unload === 'function') restore('unloadTile', unload)
    },
  }
}
