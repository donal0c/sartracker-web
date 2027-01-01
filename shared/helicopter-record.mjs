/** Compare the actual observation, not just timestamps that can coincide or run backwards. */
export function sameAircraftRecord(left, right) {
  if (left == null || right == null) return left == null && right == null
  return ['id', 'mission_id', 'slot_key', 'call_sign', 'hex_id', 'lat', 'lon', 'altitude',
    'speed', 'heading', 'last_update', 'created_at', 'updated_at'].every(key => left[key] === right[key])
}

/** No original record means add only. An edit or clear must still target the reviewed row. */
export function verifyAircraftRecord(current, expected, id) {
  if (!sameAircraftRecord(current, expected) || (current?.id ?? null) !== (id ?? null)) {
    throw new Error('Helicopter slot changed. Check the latest saved details before trying again.')
  }
}

/** Both endpoint values are valid. Never turn impossible readings into directions by wrapping. */
export function validAircraftHeading(value) {
  return Number.isFinite(value) && value >= 0 && value <= 360
}
