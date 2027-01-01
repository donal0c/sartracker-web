/** Read the explicit set on a single drawing. Never infer association from geometry or time. */
export function areaDays(value) {
  if (value == null) return []
  if (typeof value !== 'string' || value.length > 32768 || new TextEncoder().encode(value).length > 32768) {
    throw new Error('Search day selection is too large.')
  }
  let ids
  try { ids = JSON.parse(value) } catch { throw new Error('Invalid search day selection.') }
  if (!Array.isArray(ids) || !ids.length || ids.length > 128 || ids.some(id => !validId(id)) ||
    new Set(ids).size !== ids.length) throw new Error('Choose up to 128 distinct search days.')
  return ids
}

/** Match the bounded outing identity at the desktop boundary. */
function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 200 && id.trim() === id &&
    new TextEncoder().encode(id).length <= 200
}

/** Preserve omitted fields on old writers. Explicit corrections must match the value seen on opening. */
export function dayAssociation(input, existing, belongs) {
  // Check stored links even on a change of type. Never discard corrupt evidence
  // or present an impossible selection as the remedy for a damaged record.
  if (existing?.received_day_id != null || existing?.search_day_ids_json != null) {
    const invalid = 'The saved day link is invalid. No changes were saved. Check Mission → Outings and contact support.'
    let previous
    try {
      previous = existing.received_day_id != null ? [existing.received_day_id] : areaDays(existing.search_day_ids_json)
    } catch { throw new Error(invalid) }
    if (previous.some(id => !validId(id) || !belongs(id))) throw new Error(invalid)
  }
  const clue = input.type === 'clue'
  const field = clue ? 'received_day_id' : 'search_day_ids_json'
  const prior = existing?.[field] ?? null
  if (!clue && input.type !== 'search_area') {
    if (input.received_day_id != null || input.search_day_ids_json != null) throw new Error('Only clues and search areas have day links.')
    // Saving another type removes any clue link. A stale form must not silently clear it.
    if (existing?.received_day_id != null && input.expected_day_revision !== existing.day_revision) {
      throw new Error('Search day changed. Reopen this item before correcting it.')
    }
    return null
  }
  const value = input[field] === undefined ? prior : input[field]
  if (existing && value !== prior && (input.expected_day !== prior ||
    input.expected_day_revision !== existing.day_revision)) {
    throw new Error('Search day changed. Reopen this item before correcting it.')
  }
  if (value === prior || value === null) return value
  const ids = clue ? [value] : areaDays(value)
  if (ids.some(id => !validId(id) || !belongs(id))) {
    throw new Error('Choose a search day belonging to this mission.')
  }
  return value
}
