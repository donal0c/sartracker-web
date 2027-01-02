/** Match complete path components, without folding case or changing literal POSIX backslashes. */
export function folderPrefix(root: string): string {
  const separator = root.startsWith('/') ? '/' : '\\'
  return root.endsWith(separator) ? root : root + separator
}

/** Show the useful end of each directory path first, even on a narrow panel. */
export function folderName(root: string): string {
  return root.split(root.startsWith('/') ? '/' : '\\').filter(Boolean).at(-1) ?? root
}

/** Read a whole leading area token. SA10 and SA1X are never SA1. */
function areaToken(name: string): string | undefined {
  return /^SA[0-9]+(?=[._ -]|$)/i.exec(name)?.[0].toUpperCase()
}

/**
 * Propose one area folder from a file name. Needs every folder under the root,
 * including the current one, so that a second match always prevents a guess.
 */
export function suggestedAreaFolder(source: string, root: string, folders: readonly string[]): string | undefined {
  const area = areaToken(folderName(source))
  if (!area) return undefined
  const parents = source.slice(folderPrefix(root).length).split(root.startsWith('/') ? '/' : '\\').slice(0, -1)
  // The watched folder can itself be the area. Folders above it are unrelated.
  if ([folderName(root), ...parents].some(name => areaToken(name) === area)) return undefined
  const matches = folders.filter(name => areaToken(name) === area)
  return matches.length === 1 ? matches[0] : undefined
}
