import { folderPrefix } from './gpx-area-folders'
import type { GpxSourceRecord } from './gpx-source-state'

/** Present a distinct track once. A shared track cannot be hidden on another area's behalf. */
export function areaGroups(records: Readonly<Record<string, GpxSourceRecord>>, roots: readonly string[], areaRoot?: string | null) {
  const groups = new Map<string, string[]>([['', []], ['shared', []]])
  const prefixes = roots.map(folderPrefix)
  const direct = new Set(roots.filter(root => root !== areaRoot))
  for (const [id, record] of Object.entries(records)) {
    if (record.retired) continue
    const folders = new Set<string>()
    const missing = new Set(record.missingPaths)
    const unchecked = new Set(record.uncheckedPaths)
    const noSurvivor = missing.size > 0 && missing.size + unchecked.size >= record.paths.length
    for (const path of record.paths) {
      // Prefer surviving copies. Without one, retain the recorded folder so
      // the area still discloses the loss and refuses a partial zoom.
      if (noSurvivor ? !missing.has(path) : missing.has(path)) continue
      const separator = path.startsWith('/') ? '/' : '\\'
      const parent = path.slice(0, path.lastIndexOf(separator))
      folders.add(direct.has(parent) || prefixes.some(prefix => parent.startsWith(prefix)) ? parent : '')
    }
    const key = folders.size > 1 ? 'shared' : [...folders][0] ?? ''
    const ids = groups.get(key) ?? []
    ids.push(id)
    groups.set(key, ids)
  }
  return groups
}

/** Fit displayed segments only. Never infer a centre marker or silently skip a broken position. */
export function boundsForTracks(tracks: readonly { readonly geometry_json: string }[]): [[number, number], [number, number]] {
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity
  for (const track of tracks) {
    const shape = JSON.parse(track.geometry_json)
    if (shape.type !== 'MultiLineString' || !shape.coordinates?.length) throw new Error('GPX geometry is unavailable.')
    for (const line of shape.coordinates) {
      if (line.length < 2) throw new Error('GPX segment is incomplete.')
      for (const [x, y] of line) {
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 85.051129) {
          throw new Error('Cannot zoom to invalid GPX coordinates.')
        }
        west = Math.min(west, x)
        east = Math.max(east, x)
        south = Math.min(south, y)
        north = Math.max(north, y)
      }
    }
  }
  if (!Number.isFinite(west)) throw new Error('No visible GPX tracks to zoom to.')
  return [[west, south], [east, north]]
}
