'use strict'

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/iu

/**
 * When a tracker was where this saved position says, or null when ordinary
 * tracking would not keep it. These are the rules of
 * normalizeTraccarBreadcrumbPosition, which the main process cannot load; one
 * test holds the two to the same answers [DON-220].
 */
function readUsablePositionTime(row) {
  const [latitude, longitude, id, deviceId] = [row?.latitude, row?.longitude, row?.id, row?.deviceId].map(readNumber)
  if (!(Math.abs(latitude) <= 90) || !(Math.abs(longitude) <= 180) || (latitude === 0 && longitude === 0)) return null
  if (!isIdentity(id) || !isIdentity(deviceId)) return null
  return row.valid == null || row.valid === true ? readTime(row.fixTime) : null
}

/** NaN for anything that is not a finite number, including blank text. */
function readNumber(value) {
  const isNumeric = typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
  return isNumeric && Number.isFinite(Number(value)) ? Number(value) : Number.NaN
}

function isIdentity(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** Milliseconds, or null for a time without a zone or one no clock shows. */
function readTime(value) {
  const match = typeof value === 'string' ? ISO_TIME.exec(value.trim()) : null
  if (match === null) return null
  const [year, month, day, hour, minute, second, offsetHour = 0, offsetMinute = 0] = match.slice(1).map((part) => part === undefined ? undefined : Number(part))
  const exists = month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
    && hour <= 23 && minute <= 59 && second <= 59 && offsetHour * 60 + offsetMinute <= 14 * 60 && offsetMinute <= 59
  return exists ? Date.parse(value.trim()) : null
}

module.exports = { readUsablePositionTime }
