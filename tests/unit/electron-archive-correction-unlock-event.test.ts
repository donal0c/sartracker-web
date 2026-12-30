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

/** Builds an unlock whose relocation ledger has roughly the requested size. */
function unlockWithLedger(bytes: number) {
  return { reason: 'Correct', attachment_reference_relocations: ['x'.repeat(bytes)] }
}

describe('correction unlock event bounds [audit B8]', () => {
  it('reads back every unlock the correction worker is allowed to commit', () => {
    const details = unlockWithLedger(MAX_CORRECTION_UNLOCK_EVENT_BYTES - 1_024)
    expect(parseBoundedMissionEventDetails('mission_unlocked', serializeCorrectionUnlockDetails(details)))
      .toEqual(details)
  })

  it('refuses before commit an unlock its readers would reject', () => {
    expect(() => serializeCorrectionUnlockDetails(unlockWithLedger(MAX_CORRECTION_UNLOCK_EVENT_BYTES)))
      .toThrow(expect.objectContaining({ code: 'ARCHIVE_REHYDRATE_ATTACHMENT_INVALID' }))
  })

  it('keeps the 64 KiB bound for other events and for the authority fields of an unlock', () => {
    const ledger = JSON.stringify(unlockWithLedger(MAX_MISSION_EVENT_BYTES))
    const padded = JSON.stringify({ ...unlockWithLedger(1), padding: 'x'.repeat(MAX_MISSION_EVENT_BYTES) })
    expect(parseBoundedMissionEventDetails('mission_finalize_requested', ledger)).toBeNull()
    expect(parseBoundedMissionEventDetails('mission_unlocked', padded)).toBeNull()
    expect(parseBoundedMissionEventDetails('mission_unlocked',
      JSON.stringify({ reason: 'x'.repeat(MAX_MISSION_EVENT_BYTES) }))).toBeNull()
  })

  it.each(['', '{', 'null', '[]', '1', undefined, null])('rejects malformed details %s', (value) => {
    expect(parseBoundedMissionEventDetails('mission_unlocked', value)).toBeNull()
  })
})
