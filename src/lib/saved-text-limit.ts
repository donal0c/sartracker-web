/** Longest name, label or person a save accepts, in UTF-8 bytes. Matches electron/preload.cjs and mission-store.cjs. */
export const SAVED_NAME_LIMIT = 120
/** Longest description or note a save accepts, in UTF-8 bytes. */
export const SAVED_NOTES_LIMIT = 2_000

/**
 * Says why text is too long to save, or null when it fits. Counts stored bytes
 * as the save step does, so "á" uses 2 of the limit [DON-478].
 */
export function describeSavedTextOverLimit(label: string, value: string, limit: number): string | null {
  const used = new TextEncoder().encode(value).byteLength
  return used <= limit ? null
    : `${label} is too long to save: it uses ${used.toLocaleString('en-IE')} of ${limit.toLocaleString('en-IE')}. Accented letters such as á count as 2. Shorten it.`
}
