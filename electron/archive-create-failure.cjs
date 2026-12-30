'use strict'

const CREATE_CODES = new Set([
  'ARCHIVE_ATTACHMENT_CHANGED',
  'ARCHIVE_ATTACHMENT_INVALID',
  'ARCHIVE_ATTACHMENT_MISSING',
  'ARCHIVE_CANCELLED',
  'ARCHIVE_CREATE_FAILED',
  'ARCHIVE_DISK_FULL',
  'ARCHIVE_GPX_CUSTODY_UNSETTLED',
  'ARCHIVE_GPX_PROOF_FAILED',
  'ARCHIVE_INVENTORY_FAILED',
  'ARCHIVE_PLAINTEXT_CLEANUP_FAILED',
  'ARCHIVE_REPLAY_CLOCK_CONFLICT',
  'ARCHIVE_REPLAY_PROOF_FAILED',
  'ARCHIVE_SCOPE_INVALID',
  'ARCHIVE_SOURCE_CHANGED',
])

/** Accept only closed values at the worker boundary, never arbitrary suffixes. */
function closedCreateCode(code) {
  return CREATE_CODES.has(code) ? code : 'ARCHIVE_CREATE_FAILED'
}

/** Collapse internal evidence failures before sending a worker message. */
function createFailureCode(code) {
  if (typeof code === 'string' && !CREATE_CODES.has(code)) {
    if (code.startsWith('ARCHIVE_GPX_')) return 'ARCHIVE_GPX_PROOF_FAILED'
    if (code.startsWith('ARCHIVE_REPLAY_')) return 'ARCHIVE_REPLAY_PROOF_FAILED'
    if (code.startsWith('ARCHIVE_INVENTORY_')) return 'ARCHIVE_INVENTORY_FAILED'
  }
  return closedCreateCode(code)
}

module.exports = { closedCreateCode, createFailureCode }
