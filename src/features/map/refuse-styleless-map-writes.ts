import type maplibregl from 'maplibre-gl'

/** Map writes that MapLibre would otherwise answer by creating an empty style. */
const STYLE_CREATING_WRITES = ['addSource', 'addLayer', 'addImage'] as const

type StyleCreatingWrite = (typeof STYLE_CREATING_WRITES)[number]
type GuardableMap = Pick<maplibregl.Map, StyleCreatingWrite> & { readonly style?: unknown }

/** Error raised when an overlay write reaches a map whose style has been removed. */
export class StylelessMapWriteError extends Error {
  /** Names the refused write so overlay sync logs say which call reached the bare map. */
  constructor(write: StyleCreatingWrite) {
    super(`Map ${write} refused: there is no map style to add it to. The overlay will retry when a map style is loaded.`)
    this.name = 'StylelessMapWriteError'
  }
}

/**
 * Stops overlay writes from silently creating an overlay-only style on a map
 * whose style was removed (MapLibre's lazy empty style). Without this, a late
 * write can make the map look ready with no basemap, and a coordinate target
 * could attach to it [AUD-06]. The refused write throws, so overlay sync
 * retries and reports the style as unavailable instead.
 */
export function refuseStylelessMapWrites(map: GuardableMap): void {
  for (const write of STYLE_CREATING_WRITES) {
    const original = map[write] as (...args: unknown[]) => unknown
    const guarded = function (this: GuardableMap, ...args: unknown[]) {
      if (map.style === undefined || map.style === null) throw new StylelessMapWriteError(write)
      return original.apply(this, args)
    }
    Object.defineProperty(map, write, { value: guarded, configurable: true, writable: true })
  }
}
