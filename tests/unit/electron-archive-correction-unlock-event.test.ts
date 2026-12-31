import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  MAX_CORRECTION_UNLOCK_EVENT_BYTES,
  MAX_MISSION_EVENT_BYTES,
  parseBoundedMissionEventDetails: parseForMission,
  serializeCorrectionUnlockDetails: serializeForMission,
} = require('../../electron/archive-correction-unlock-event.cjs') as {
  readonly MAX_CORRECTION_UNLOCK_EVENT_BYTES: number
  readonly MAX_MISSION_EVENT_BYTES: number
  readonly parseBoundedMissionEventDetails: (eventType: string, detailsJson: unknown, missionId: string) => unknown
  readonly serializeCorrectionUnlockDetails: (details: unknown, missionId: string) => string
}

const { createCorrectionAttachmentCustodyPlan, isAttachmentNameForId } = require(
  '../../electron/archive-correction-custody.cjs') as {
  readonly createCorrectionAttachmentCustodyPlan: (input: unknown) => { readonly entries: readonly { readonly targetName: string }[] }
  readonly isAttachmentNameForId: (name: string, attachmentId: string) => boolean
}

const OPERATION_ID = 'operation-1'
const FOLDER = '/missions/mission-1/attachments/'
const parseBoundedMissionEventDetails = (eventType: string, detailsJson: unknown) =>
  parseForMission(eventType, detailsJson, 'mission-1')
const serializeCorrectionUnlockDetails = (details: unknown) => serializeForMission(details, 'mission-1')
const TOKEN = createHash('sha256').update(OPERATION_ID).digest('hex').slice(0, 16)

/** Builds one relocation this operation could have made. */
function relocation(index: number) {
  return {
    referenceKind: 'marker',
    referenceId: `marker-${index}`,
    previous: { attachment_path: `/${'p'.repeat(3_000)}${FOLDER}photo.jpg` },
    replacement: { attachment_path: `C:${FOLDER.replaceAll('/', '\\')}correction-${TOKEN}-0000-photo-${'a'.repeat(16)}.jpg` },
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
      ...relocation(9_999), replacement: { attachment_path: `${FOLDER}correction-${'0'.repeat(16)}-0000-photo-${'a'.repeat(16)}.jpg` },
    }]],
    ['an original path unlike the other references to the same photo', (ledger: unknown[]) => [...ledger, {
      ...relocation(9_999), previous: { attachment_path: `/data${FOLDER}photo.jpg` },
    }]],
    ['one original for two restored photos', (ledger: unknown[]) => [...ledger, {
      ...relocation(9_999), replacement: { attachment_path: relocation(0).replacement.attachment_path.replace('-0000-', '-0001-') },
    }]],
    ['restored photos outside the mission folder', (ledger: unknown[]) => ledger.map((entry) => ({
      ...entry as object, replacement: { attachment_path: `/elsewhere/correction-${TOKEN}-0000-photo-${'a'.repeat(16)}.jpg` },
    }))],
    ...['data', '/data/..', '/data/.', '/data/', '/da\nta'].map((folder): [string, (ledger: unknown[]) => unknown[]] => [
      `every original in the impossible folder ${JSON.stringify(folder)}`,
      // Padded so that the record stays above the size at which the list is checked.
      (ledger) => ledger.map((entry) => ({ ...entry as object, previous: { attachment_path: `${folder}/${'p'.repeat(3_000)}${FOLDER}photo.jpg` } })),
    ]),
    ['a relative path naming another photo', (ledger: unknown[]) => [...ledger, {
      ...relocation(9_999),
      previous: { ...relocation(0).previous, relative_path: 'missions/mission-1/attachments/other.jpg' },
      replacement: { ...relocation(0).replacement, relative_path: 'missions/mission-1/attachments/other.jpg' },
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

  it.each(['archive_correction_operation_id', 'restored_from_archive_id'])('rejects an oversized unlock whose %s is not text', (field) => {
    for (const value of [{ toString: null }, 7, ['a']]) {
      expect(parseBoundedMissionEventDetails('mission_unlocked', JSON.stringify({
        ...unlockWithLedger(MAX_MISSION_EVENT_BYTES * 2), [field]: value,
      }))).toBeNull()
    }
  })

  it('rejects an oversized unlock with fields nested too deeply to serialize', () => {
    const nested = `${'['.repeat(15_000)}${']'.repeat(15_000)}`
    const document = JSON.stringify(unlockWithLedger(MAX_MISSION_EVENT_BYTES * 2)).replace(/\}$/u, `,"extra":${nested}}`)
    expect(parseBoundedMissionEventDetails('mission_unlocked', document)).toBeNull()
  })

  it.each(['photo.jpg', '写真.jpg'])('matches a photo saved as %s with its attachment ID through repeated restores', (displayName) => {
    const id = '0a1b2c3d-1111-4222-8333-444455556666'
    let name = `${id}-${displayName}`
    for (let restores = 0; restores <= 4; restores += 1) {
      expect(isAttachmentNameForId(name, id)).toBe(true)
      // The whole ID survives one restore and its first 15 characters a second; later names hold none of it.
      expect(isAttachmentNameForId(name, `${id.slice(0, -1)}7`)).toBe(restores > 1)
      expect(isAttachmentNameForId(name, `f${id.slice(1)}`)).toBe(restores > 2)
      const [entry] = createCorrectionAttachmentCustodyPlan({
        missionId: 'mission-1', archiveId: 'archive-1', operationId: `operation-${restores}`, finalizedEpoch: 1,
        targetIdentity: { dev: '1', ino: '1' },
        mappings: [{ entryName: `attachments/${name}`, sourceRelativePath: name, sha256: 'b'.repeat(64), sizeBytes: 1 }],
      }).entries
      name = String(entry?.targetName)
    }
  })

  it.each(['', '{', 'null', '[]', '1', undefined, null])('rejects malformed details %s', (value) => {
    expect(parseBoundedMissionEventDetails('mission_unlocked', value)).toBeNull()
  })
})
