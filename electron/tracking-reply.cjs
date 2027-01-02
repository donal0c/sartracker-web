'use strict'

const { readUsablePositionTime } = require('./usable-position.cjs')

/** Larger replies are never read here, because reading one would hold up recording. */
const MAX_REPLY_BYTES = 8 * 1024 * 1024
const KINDS = { session: 'session', devices: 'roster', groups: 'groups', positions: 'positions' }

/**
 * What one request to the tracking server asks for. Anything not recognised is
 * 'other', so that its answer can never prove anything.
 *
 * @returns {{ kind: 'session' | 'roster' | 'groups' | 'positions' | 'history' | 'other', deviceId?: string, from?: number, to?: number }}
 */
function describeTrackingRequest(url) {
  let parsed
  try { parsed = new URL(url) } catch { return { kind: 'other' } }
  const kind = KINDS[/\/api\/([a-z]+)$/u.exec(parsed.pathname)?.[1]] ?? 'other'
  if (kind !== 'positions' || parsed.search === '') return { kind }
  const deviceId = parsed.searchParams.get('deviceId')
  const from = Date.parse(parsed.searchParams.get('from') ?? '')
  const to = Date.parse(parsed.searchParams.get('to') ?? '')
  if (deviceId === null || !Number.isFinite(from)) return { kind: 'other' }
  // Without a readable end, it may be about everything since.
  return { kind: 'history', deviceId, from, to: Number.isFinite(to) ? to : Infinity }
}

/** The value in a complete reply, or undefined when it is too large or not JSON. */
function parseTrackingReply(text) {
  if (text.length > MAX_REPLY_BYTES) return undefined
  try { return JSON.parse(text) } catch { return undefined }
}

/**
 * True only for a value that answers this request: the right shape, and every
 * row about what was asked. For positions that are all unusable this is still
 * true; see hasUsablePosition.
 */
function answersRequest({ kind, deviceId, from, to }, value) {
  if (kind === 'session') return isRecord(value)
  if (!Array.isArray(value) || !value.every(isRecord)) return false
  switch (kind) {
    case 'roster': case 'groups': return value.every((row) => isIdentity(row.id))
    case 'positions': return value.every((row) => isIdentity(row.deviceId))
    case 'history': return value.every((row) => {
      const at = Date.parse(row.fixTime)
      return String(row.deviceId) === deviceId && at >= from && at <= to
    })
    default: return false
  }
}

function hasUsablePosition(rows) {
  return rows.some((row) => readUsablePositionTime(row) !== null)
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isIdentity(value) {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0
}

module.exports = { MAX_REPLY_BYTES, answersRequest, describeTrackingRequest, hasUsablePosition, parseTrackingReply }
