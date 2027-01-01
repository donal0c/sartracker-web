/** Match complete path components, without folding case or changing literal POSIX backslashes. */
export function folderPrefix(root: string): string {
  const separator = root.startsWith('/') ? '/' : '\\'
  return root.endsWith(separator) ? root : root + separator
}

/** Show the useful end of each directory path first, even on a narrow panel. */
export function folderName(root: string): string {
  return root.split(root.startsWith('/') ? '/' : '\\').filter(Boolean).at(-1) ?? root
}
