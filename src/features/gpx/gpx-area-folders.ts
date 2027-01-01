import type { GpxTrackImport } from '../../infrastructure/mission-store/tauri-mission-store'

/** Match complete path components, without folding case or changing literal POSIX backslashes. */
export function folderPrefix(root: string): string {
  const separator = root.startsWith('/') ? '/' : '\\'
  return root.endsWith(separator) ? root : root + separator
}

/** Show the useful end of each directory path first, even on a narrow panel. */
export function folderName(root: string): string {
  return root.split(root.startsWith('/') ? '/' : '\\').filter(Boolean).at(-1) ?? root
}

/** A presentation group only. Never assign an outing, area or visibility from a file path. */
export function groupGpxPage(imports: readonly GpxTrackImport[], root: string | null) {
  if (root === null) return imports.map(entry => ({ entry, heading: undefined }))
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
