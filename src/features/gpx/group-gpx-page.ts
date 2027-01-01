import type { GpxTrackImport } from '../../infrastructure/mission-store/tauri-mission-store'
import { folderPrefix } from './gpx-area-folders'

/** A presentation group only. Never assign an outing, area or visibility from a file path. */
export function groupGpxPage(imports: readonly GpxTrackImport[], root: string) {
  const prefix = folderPrefix(root)
  const separator = prefix.slice(-1)
  const groups = new Map<string, GpxTrackImport[]>([['', []]])
  for (const entry of imports) {
    const relative = entry.source_path.startsWith(prefix) ? entry.source_path.slice(prefix.length) : ''
    const parts = relative.split(separator)
    const group = parts.length > 1 && parts.every(part => part && part !== '.' && part !== '..')
      ? parts.slice(0, -1).join(separator) : ''
    const entries = groups.get(group) ?? []
    entries.push(entry)
    groups.set(group, entries)
  }
  return [...groups].flatMap(([group, entries]) => entries.map((entry, index) => ({
    entry, heading: index > 0 ? undefined : group === '' ? 'Unallocated' : 'Folder · ' + group,
  })))
}
