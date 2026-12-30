import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  parseBoundedMissionEventDetails,
  serializeCorrectionUnlockDetails,
} = require('../../electron/archive-correction-unlock-event.cjs') as {
  readonly MAX_CORRECTION_UNLOCK_EVENT_BYTES: number
  readonly MAX_MISSION_EVENT_BYTES: number
  readonly parseBoundedMissionEventDetails: (eventType: string, detailsJson: unknown) => unknown
  readonly serializeCorrectionUnlockDetails: (details: unknown) => string
}

const OPERATION_ID = 'operation-1'
const TOKEN = createHash('sha256').update(OPERATION_ID).digest('hex').slice(0, 16)

/** Builds one relocation this operation could have made. */
function relocation(index: number) {
  return {
    referenceKind: 'marker',
    referenceId: `marker-${index}`,
    previous: { attachment_path: `/data/${'p'.repeat(3_000)}.jpg` },
    replacement: { attachment_path: `C:\\data\\correction-${TOKEN}-0000-photo-${'a'.repeat(16)}.jpg` },
  }
}

/** Builds a correction unlock whose valid relocation ledger stays just within the requested size. */
function unlockWithLedger(bytes: number) {
  const count = Math.floor((bytes - 1_024) / (JSON.stringify(relocation(9_999)).length + 1))
  return {
    reason: 'Correct',
    restored_from_archive_id: 'archive-1',
    archive_correction_operation_id: OPERATION_ID,
    attachment_reference_relocations: Array.from({ length: count }, (_, index) => relocation(index)),
    resulting_status: 'finished',
    storage_state: 'live',
  }
}

describe('correction unlock event bounds [audit B8]', () => {
  it('reads back every unlock the correction worker is allowed to commit', () => {
    const details = unlockWithLedger(MAX_CORRECTION_UNLOCK_EVENT_BYTES)
    expect(parseBoundedMissionEventDetails('mission_unlocked', serializeCorrectionUnlockDetails(details)))
      .toEqual(details)
  })

  it('refuses before commit an unlock its readers would reject', () => {
    expect(() => serializeCorrectionUnlockDetails(unlockWithLedger(MAX_CORRECTION_UNLOCK_EVENT_BYTES + 8_192)))
      .toThrow(expect.objectContaining({ code: 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID' }))
  })

  it('keeps the 64 KiB bound for other events and for the authority fields of an unlock', () => {
    const ledger = JSON.stringify(unlockWithLedger(MAX_MISSION_EVENT_BYTES * 2))
    const padded = JSON.stringify({ ...unlockWithLedger(8_192), padding: 'x'.repeat(MAX_MISSION_EVENT_BYTES) })
    expect(parseBoundedMissionEventDetails('mission_finalize_requested', ledger)).toBeNull()
    expect(parseBoundedMissionEventDetails('mission_unlocked', padded)).toBeNull()
    expect(parseBoundedMissionEventDetails('mission_unlocked',
      JSON.stringify({ reason: 'x'.repeat(MAX_MISSION_EVENT_BYTES) }))).toBeNull()
  })

  it.each([
    ['arbitrary text', () => ['x'.repeat(MAX_MISSION_EVENT_BYTES)]],
    ['a duplicated reference', (ledger: unknown[]) => [...ledger, ledger[0]]],
    ['an unknown reference kind', (ledger: unknown[]) => [...ledger, { ...relocation(9_999), referenceKind: 'drawing' }]],
    ['an extra field', (ledger: unknown[]) => [...ledger, { ...relocation(9_999), note: 'x' }]],
    ['a missing previous path', (ledger: unknown[]) => [...ledger, { ...relocation(9_999), previous: {} }]],
    ['a path another operation made', (ledger: unknown[]) => [...ledger, {
      ...relocation(9_999), replacement: { attachment_path: `/data/correction-${'0'.repeat(16)}-0000-photo-${'a'.repeat(16)}.jpg` },
    }]],
  ])('rejects an oversized ledger with %s', (_label, edit) => {
    const details = unlockWithLedger(MAX_MISSION_EVENT_BYTES * 2)
    expect(parseBoundedMissionEventDetails('mission_unlocked', JSON.stringify(details))).toEqual(details)
    expect(parseBoundedMissionEventDetails('mission_unlocked', JSON.stringify({
      ...details, attachment_reference_relocations: edit(details.attachment_reference_relocations),
    }))).toBeNull()
  })

  it.each([
    'restored_from_archive_id', 'archive_correction_operation_id', 'resulting_status', 'storage_state',
  ])('rejects an oversized unlock without %s', (field) => {
    expect(parseBoundedMissionEventDetails('mission_unlocked', JSON.stringify({
      ...unlockWithLedger(MAX_MISSION_EVENT_BYTES * 2), [field]: undefined,
    }))).toBeNull()
  })

  it.each(['', '{', 'null', '[]', '1', undefined, null])('rejects malformed details %s', (value) => {
    expect(parseBoundedMissionEventDetails('mission_unlocked', value)).toBeNull()
  })
})
