import {
  createWriteStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { Readable } from 'node:stream'

import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../electron/mission-store.cjs') as {
  readonly createElectronMissionStore: (options: { readonly userDataPath: string }) => {
    readonly close: () => void
  }
}
const { readArchiveCleanupMembershipGeneration } = require(
  '../../electron/archive-cleanup-membership.cjs',
) as {
  readonly readArchiveCleanupMembershipGeneration: (
    database: InstanceType<typeof Database>,
    missionId: string,
  ) => number
}
const { startMissionArchiveCreateWorker } = require(
  '../../electron/mission-archive-runner.cjs',
) as {
  readonly startMissionArchiveCreateWorker: (input: {
    readonly request: Readonly<Record<string, unknown>>
  }) => Promise<ArchiveCreateResult> & { readonly workerExited: Promise<void> }
}
const {
  canonicalJson,
  parseCanonicalJson,
  readArchiveContainer,
  readArchivePreamble,
  writeArchiveContainer,
} = require('../../electron/archive-container.cjs') as ArchiveContainerModule
const {
  generateMissionArchiveKey,
  unwrapMissionArchiveKey,
  wrapMissionArchiveKey,
  zeroBuffer,
} = require('../../electron/archive-crypto.cjs') as ArchiveCryptoModule
const { verifyMissionArchiveFile } = require('../../electron/archive-verify.cjs') as {
  readonly verifyMissionArchiveFile: (input: Readonly<Record<string, unknown>>) => Promise<unknown>
}

interface ArchiveCreateResult {
  readonly temporaryRelativePath: string
  readonly ciphertextSha256: string
  readonly sizeBytes: number
}

interface ArchiveHeader {
  readonly cipher: string
  readonly container_version: number
  readonly created_at: string
  readonly request_event_rowid: number
  readonly frame_size: number
  readonly framing: string
  readonly inventory_version: number
  readonly key_slot_count: number
  readonly mission_id: string
  readonly nonce_prefix: string
  readonly previous_archive_sha256: string | null
  readonly schema_version: number
}

interface ArchiveEntry {
  readonly name: string
  readonly bytes: Buffer
}

interface ArchivePreamble {
  readonly header: ArchiveHeader
  readonly keySlots: readonly Readonly<Record<string, unknown>>[]
  readonly headerDigest: Buffer
}

interface ArchiveContainerModule {
  readonly canonicalJson: (value: unknown) => string
  readonly parseCanonicalJson: (bytes: Buffer, label: string) => unknown
  readonly readArchivePreamble: (
    readable: NodeJS.ReadableStream | AsyncIterable<Buffer>,
  ) => Promise<ArchivePreamble>
  readonly readArchiveContainer: (input: {
    readonly readable: NodeJS.ReadableStream | AsyncIterable<Buffer>
    readonly missionArchiveKey: Buffer
    readonly onEntryStart: (entry: { readonly name: string; readonly size: bigint }) => void
    readonly onEntryChunk: (
      entry: { readonly name: string; readonly size: bigint },
      chunk: Buffer,
    ) => void
    readonly onEntryEnd: (entry: { readonly name: string; readonly size: bigint }) => void
  }) => Promise<unknown>
  readonly writeArchiveContainer: (input: {
    readonly writable: NodeJS.WritableStream
    readonly header: ArchiveHeader
    readonly keySlots: readonly Readonly<Record<string, unknown>>[]
    readonly missionArchiveKey: Buffer
    readonly entries: readonly {
      readonly name: string
      readonly size: number
      readonly source: Buffer
    }[]
  }) => Promise<{
    readonly ciphertextSha256: string
    readonly sizeBytes: number
    readonly frameCount: bigint
    readonly headerDigest: string
  }>
}

interface ArchiveCryptoModule {
  readonly generateMissionArchiveKey: () => Buffer
  readonly unwrapMissionArchiveKey: (input: {
    readonly slot: Readonly<Record<string, unknown>>
    readonly secret: string | Buffer
    readonly headerDigest: Buffer
  }) => Promise<Buffer>
  readonly wrapMissionArchiveKey: (input: {
    readonly missionArchiveKey: Buffer
    readonly slotType: 'passphrase' | 'recovery'
    readonly slotId: string
    readonly secret: string | Buffer
    readonly headerDigest: Buffer
  }) => Promise<Readonly<Record<string, unknown>>>
  readonly zeroBuffer: (value: Buffer) => void
}

interface ManifestEntryProof {
  readonly name: string
  readonly sha256: string
  readonly size_bytes: number
}

interface ArchiveManifest extends Readonly<Record<string, unknown>> {
  readonly entries: readonly ManifestEntryProof[]
}

const operationId = '11111111-1111-4111-8111-111111111111'
const archiveId = '22222222-2222-4222-8222-222222222222'
const requestEventId = '33333333-3333-4333-8333-333333333333'
const passphrase = 'Four calm words 2026!'
const recoveryCode = '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567'
const fenceRequestedAt = '2026-08-29T18:59:59.000Z'
const createdAt = '2026-08-29T19:00:00.000Z'
const maximumTestArchiveBytes = 16 * 1024 * 1024
const temporaryDirectories = new Set<string>()

afterEach(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
  temporaryDirectories.clear()
})

/** Creates a small v13 source store and one real production-created archive. */
async function createArchiveFixture(seed?: (database: InstanceType<typeof Database>) => void) {
  const userDataPath = mkdtempSync(path.join(tmpdir(), 'sartracker-semantic-attack-'))
  temporaryDirectories.add(userDataPath)
  const store = createElectronMissionStore({ userDataPath })
  store.close()
  const databasePath = path.join(userDataPath, 'mission-store.sqlite')
  const archiveDirectory = path.join(userDataPath, 'archives')
  const db = new Database(databasePath)
  db.prepare(`INSERT INTO missions (
    id, name, status, start_time, finish_time, paused_seconds, schema_version
  ) VALUES ('mission-a', 'Mission A', 'finished', ?, ?, 0, 13)`).run(
    '2026-08-29T10:00:00.000Z',
    '2026-08-29T12:00:00.000Z',
  )
  seed?.(db)
  const cleanupMembershipGeneration = readArchiveCleanupMembershipGeneration(db, 'mission-a')
  db.prepare(`INSERT INTO mission_events (
    rowid, id, mission_id, event_type, timestamp, details_json,
    recorded_at, recording_completeness
  ) VALUES (42, ?, 'mission-a', 'mission_finalize_requested', ?, ?, ?, 'complete')`).run(
    requestEventId,
    fenceRequestedAt,
    JSON.stringify({
      resulting_status: 'finished',
      archive_id: archiveId,
      operation_id: operationId,
      archive_kind: 'finalized',
      archive_relative_path: `${archiveId}.sararch`,
      cleanup_membership_generation: cleanupMembershipGeneration,
      protected_finalization_epoch: null,
    }),
    fenceRequestedAt,
  )
  db.prepare(`INSERT INTO mission_finalization_fences (mission_id, requested_at)
    VALUES ('mission-a', ?)`).run(fenceRequestedAt)
  db.close()

  const result = await startMissionArchiveCreateWorker({
    request: {
      operationId,
      archiveId,
      databasePath,
      archiveDirectory,
      missionId: 'mission-a',
      requestEventRowid: 42,
      fenceRequestedAt,
      requestEventId,
      archiveKind: 'finalized',
      createdAt,
      schemaVersion: 13,
      inventoryVersion: 1,
      previousArchiveSha256: null,
      protectedFinalizationEpoch: null,
      passphrase,
      recoveryCode,
    },
  })
  return { userDataPath, databasePath, archiveDirectory, result }
}

/** Decrypts the small fixture archive with the production reader for controlled repackaging. */
async function readFixtureEntries(
  fixture: Awaited<ReturnType<typeof createArchiveFixture>>,
) {
  const archivePath = path.join(fixture.archiveDirectory, fixture.result.temporaryRelativePath)
  const archiveBytes = readFileSync(archivePath)
  if (archiveBytes.byteLength > maximumTestArchiveBytes) {
    throw new Error('Semantic attack fixture unexpectedly exceeded its test-only memory bound.')
  }
  const preamble = await readArchivePreamble(Readable.from([archiveBytes]))
  const passphraseSlot = preamble.keySlots.find((slot) => slot.slotType === 'passphrase')
  if (passphraseSlot === undefined) throw new Error('Fixture archive has no passphrase slot.')
  const missionArchiveKey = await unwrapMissionArchiveKey({
    slot: passphraseSlot,
    secret: Buffer.from(passphrase, 'utf8'),
    headerDigest: preamble.headerDigest,
  })
  const entries: ArchiveEntry[] = []
  let chunks: Buffer[] | null = null
  let currentName: string | null = null
  try {
    await readArchiveContainer({
      readable: Readable.from([archiveBytes]),
      missionArchiveKey,
      onEntryStart: (entry) => {
        if (entry.size > BigInt(maximumTestArchiveBytes)) {
          throw new Error(`Semantic attack entry ${entry.name} exceeded its test-only bound.`)
        }
        currentName = entry.name
        chunks = []
      },
      onEntryChunk: (_entry, chunk) => {
        if (chunks === null) throw new Error('Fixture entry chunks arrived out of order.')
        chunks.push(Buffer.from(chunk))
      },
      onEntryEnd: (entry) => {
        if (chunks === null || currentName !== entry.name) {
          throw new Error('Fixture entry completion arrived out of order.')
        }
        entries.push({ name: entry.name, bytes: Buffer.concat(chunks) })
        chunks.forEach((chunk) => chunk.fill(0))
        chunks = null
        currentName = null
      },
    })
    return { entries, header: preamble.header }
  } finally {
    zeroBuffer(missionArchiveKey)
    preamble.headerDigest.fill(0)
    chunks?.forEach((chunk) => chunk.fill(0))
  }
}

/** Writes a validly encrypted semantic substitution with fresh MAK, nonce prefix, and slots. */
async function writeReencryptedAttack(
  fixture: Awaited<ReturnType<typeof createArchiveFixture>>,
  originalHeader: ArchiveHeader,
  name: string,
  entries: readonly ArchiveEntry[],
) {
  const noncePrefix = randomBytes(4)
  const header: ArchiveHeader = {
    ...originalHeader,
    nonce_prefix: noncePrefix.toString('base64'),
  }
  const headerDigest = createHash('sha256').update(canonicalJson(header), 'utf8').digest()
  const missionArchiveKey = generateMissionArchiveKey()
  const relativePath = `${archiveId}.sararch`
  const outputPath = path.join(fixture.archiveDirectory, relativePath)
  try {
    const keySlots = await Promise.all([
      wrapMissionArchiveKey({
        missionArchiveKey,
        slotType: 'passphrase',
        slotId: 'passphrase-v1',
        secret: passphrase,
        headerDigest,
      }),
      wrapMissionArchiveKey({
        missionArchiveKey,
        slotType: 'recovery',
        slotId: 'recovery-v1',
        secret: recoveryCode,
        headerDigest,
      }),
    ])
    const written = await writeArchiveContainer({
      writable: createWriteStream(outputPath, { flags: 'wx', mode: 0o600 }),
      header,
      keySlots,
      missionArchiveKey,
      entries: entries.map((entry) => ({
        name: entry.name,
        size: entry.bytes.byteLength,
        source: entry.bytes,
      })),
    })
    return {
      archiveRelativePath: relativePath,
      ciphertextSha256: written.ciphertextSha256,
      sizeBytes: written.sizeBytes,
      frameCount: Number(written.frameCount),
      headerSha256: written.headerDigest,
      manifestSha256: createHash('sha256')
        .update(entries.find((entry) => entry.name === 'manifest.json')?.bytes
          ?? Buffer.alloc(0)).digest('hex'),
      entryCount: entries.length,
      tableCount: 49,
    }
  } finally {
    zeroBuffer(missionArchiveKey)
    headerDigest.fill(0)
    noncePrefix.fill(0)
  }
}

/** Builds the verifier's exact registered identity for one attacked archive. */
function verifyRequest(
  fixture: Awaited<ReturnType<typeof createArchiveFixture>>,
  operationIdForVerification: string,
  attack: {
    readonly archiveRelativePath: string
    readonly ciphertextSha256: string
    readonly sizeBytes: number
    readonly frameCount: number
    readonly headerSha256: string
    readonly manifestSha256: string
    readonly entryCount: number
    readonly tableCount: number
  },
) {
  return {
    operationId: operationIdForVerification,
    archiveId,
    archiveKind: 'finalized',
    archiveDirectory: fixture.archiveDirectory,
    archiveRelativePath: attack.archiveRelativePath,
    databasePath: fixture.databasePath,
    missionId: 'mission-a',
    requestEventRowid: 42,
    requestEventId,
    creationOperationId: operationId,
    protectedFinalizationEpoch: null,
    createdAt,
    containerVersion: 2,
    schemaVersion: 13,
    inventoryVersion: 1,
    ciphertextSha256: attack.ciphertextSha256,
    previousArchiveSha256: null,
    sizeBytes: attack.sizeBytes,
    frameCount: attack.frameCount,
    headerSha256: attack.headerSha256,
    manifestSha256: attack.manifestSha256,
    entryCount: attack.entryCount,
    tableCount: attack.tableCount,
  }
}

/** Runs the independent verifier and asserts its owned plaintext directory was swept. */
async function expectRejectedWithoutPlaintext(
  fixture: Awaited<ReturnType<typeof createArchiveFixture>>,
  operationIdForVerification: string,
  attack: Awaited<ReturnType<typeof writeReencryptedAttack>>,
  expectedCode: string,
) {
  await expect(verifyMissionArchiveFile({
    request: verifyRequest(fixture, operationIdForVerification, attack),
    passphraseBytes: Buffer.from(passphrase, 'utf8'),
    recoveryCodeBytes: Buffer.from(recoveryCode, 'utf8'),
    cancellationFlag: new Int32Array(new SharedArrayBuffer(4)),
  })).rejects.toMatchObject({ code: expectedCode })
  expect(existsSync(path.join(
    fixture.archiveDirectory,
    '.verification',
    operationIdForVerification,
  ))).toBe(false)
}

/** Saves a marker at the first time, then its moved position at the second time. */
function seedMovedMarker(
  database: InstanceType<typeof Database>,
  firstSavedAt: string,
  secondSavedAt: string,
): void {
  const insert = database.prepare(`INSERT INTO mission_object_versions (
    id, mission_id, object_type, object_id, version_sequence, operation,
    effective_at, recorded_at, completeness, state_json
  ) VALUES (?, 'mission-a', 'marker', 'marker-a', ?, ?, ?, ?, 'complete', ?)`)
  for (const [sequence, operation, savedAt, lat] of [
    [1, 'created', firstSavedAt, 52.1],
    [2, 'updated', secondSavedAt, 52.2],
  ] as const) {
    insert.run(
      `version-${sequence}`, sequence, operation, savedAt, savedAt,
      JSON.stringify({ id: 'marker-a', type: 'clue', lat, lon: -9.7 }),
    )
  }
}

/** Saves a marker on a fast clock, then moves it after the clock was corrected backwards. */
function seedClockCorrectedMarker(database: InstanceType<typeof Database>): void {
  seedMovedMarker(database, '2026-08-29T11:50:00.000Z', '2026-08-29T11:40:00.000Z')
}

/**
 * Sample digests written by the released code before DON-489 for the
 * clock-corrected marker above, in sample order. Real old output: never
 * regenerate these from current code.
 */
const SEALED_BEFORE_SAVE_ORDER_RANKING: readonly string[] = [
  '40ea2e4b53551e8b864c13840df9d7a1ea6c34b163a1e051a0792d3a2383be02',
  '5ea27121edf678ca40d1500bbeaa53ff12b3edfd83629ff0eae83ce95c49a419',
  '87da95494bb8062b36a42682fe43a7079892a79673767f3f3e79184680e7dcd0',
  '8b51ed53d27fea09b525ddfe6350ef9047793ff694810625051fd17cafb30e49',
  '9c570cfbd4b8a82e082ef8e8078302c5ae0ece930fb3c23376341002e6022d9b',
]

/** Saves a Pause on a fast clock, then a Resume after the clock was corrected backwards. */
function seedClockCorrectedLifecycle(database: InstanceType<typeof Database>): void {
  const insert = database.prepare(`INSERT INTO mission_events (
    id, mission_id, event_type, timestamp, details_json, recorded_at, recording_completeness
  ) VALUES (?, 'mission-a', ?, ?, NULL, ?, 'complete')`)
  for (const [kind, time] of [['created', '10:00'], ['paused', '11:00'], ['resumed', '10:30'], ['finished', '12:00']]) {
    const savedAt = `2026-08-29T${time}:00.000Z`
    insert.run(`event-${kind}`, `mission_${kind}`, savedAt, savedAt)
  }
}

/**
 * Sample digests for the clock-corrected marker and lifecycle above, written by
 * the real older code: release 13.9 (c7c65a7d), and the builds between DON-489
 * and the lifecycle fix (fd489d9f), which ranked objects by save order but
 * mission state by clock time. Never regenerate these from current code.
 */
const SEALED_WITH_CLOCK_ORDERED_LIFECYCLE = {
  'release 13.9': [
    'd8981ed516917b1d5898be559a1cd9d4133f38c7bde47d6fbeabf345f05da9f7',
    '9990bb5c13f15304251458c2eb684c617e853c7d5dae5c79f92c91d3185bb883',
    '0e5a514404de69550dfdb3b40fab2b1b27b32d1e8f411925de596605ef1a7113',
    '483745545512e551200539f69d331fe8a5df5100d2e3cc988dad919173a6ec8e',
    '1855f0a170cbd5ac58adc7c8e503444dc56f332eae603041bebd3694805be73e',
  ],
  'a build after DON-489': [
    'd8981ed516917b1d5898be559a1cd9d4133f38c7bde47d6fbeabf345f05da9f7',
    '9990bb5c13f15304251458c2eb684c617e853c7d5dae5c79f92c91d3185bb883',
    'd09f1b04cc244bfcf2514083f95f4326c8330e8afd5dc33508df5fdc5d55483d',
    'f55cc994f1158a2449374c8dabf7246f2e9f90b1df0855a62130de9463d0c3a6',
    'abe7d7d345e4a68923f91a105fcc4c6dfd14aed8d54d765c70ebd98f7c16fbbe',
  ],
} as const

/** Seeds both clock-corrected histories. */
function seedClockCorrectedMission(database: InstanceType<typeof Database>): void {
  seedClockCorrectedMarker(database)
  seedClockCorrectedLifecycle(database)
}

/** Reseals the fixture with its Replay sample digests replaced, as an older app would have written them. */
async function resealWithReplayDigests(
  fixture: Awaited<ReturnType<typeof createArchiveFixture>>,
  digests: readonly string[],
) {
  const { entries, header } = await readFixtureEntries(fixture)
  let currentDigests: readonly string[] = []
  const resealed = await writeReencryptedAttack(fixture, header, 'older-replay-proof', entries.map((entry) => {
    if (entry.name !== 'manifest.json') return entry
    const manifest = parseCanonicalJson(entry.bytes, 'test manifest') as ArchiveManifest & {
      readonly replay_semantic_proof: { readonly samples: readonly { readonly semantic_sha256: string }[] }
    }
    const proof = manifest.replay_semantic_proof
    currentDigests = proof.samples.map((sample) => sample.semantic_sha256)
    expect(currentDigests).toHaveLength(digests.length)
    return { ...entry, bytes: Buffer.from(canonicalJson({
      ...manifest,
      replay_semantic_proof: {
        ...proof,
        samples: proof.samples.map((sample, index) => ({ ...sample, semantic_sha256: digests[index] })),
      },
    }), 'utf8') }
  }))
  return { resealed, currentDigests }
}

describe('mission archive semantic substitution attacks', () => {
  it('still verifies an archive sealed before Replay used save order, after a clock correction [DON-489]', async () => {
    const fixture = await createArchiveFixture(seedClockCorrectedMarker)
    const { resealed, currentDigests } = await resealWithReplayDigests(fixture, SEALED_BEFORE_SAVE_ORDER_RANKING)
    expect(currentDigests).not.toEqual(SEALED_BEFORE_SAVE_ORDER_RANKING)

    await expect(verifyMissionArchiveFile({
      request: verifyRequest(fixture, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', resealed),
      passphraseBytes: Buffer.from(passphrase, 'utf8'),
      recoveryCodeBytes: Buffer.from(recoveryCode, 'utf8'),
      cancellationFlag: new Int32Array(new SharedArrayBuffer(4)),
    })).resolves.toMatchObject({
      replaySemantic: {
        samples: SEALED_BEFORE_SAVE_ORDER_RANKING.map((semanticSha256) => ({ semanticSha256 })),
      },
    })
  }, 90_000)

  it('rejects an older archive when the position Replay now shows differs in the live store [DON-489]', async () => {
    const fixture = await createArchiveFixture(seedClockCorrectedMarker)
    const { resealed } = await resealWithReplayDigests(fixture, SEALED_BEFORE_SAVE_ORDER_RANKING)
    // The earlier order shows the unchanged first save on both sides, so only
    // a comparison under the current order can see this difference.
    const liveDatabase = new Database(fixture.databasePath)
    try {
      expect(liveDatabase.prepare(`UPDATE mission_object_versions
        SET state_json = json_set(state_json, '$.lat', 52.3) WHERE id = 'version-2'`).run().changes).toBe(1)
    } finally {
      liveDatabase.close()
    }
    await expectRejectedWithoutPlaintext(
      fixture, 'dddddddd-dddd-4ddd-8ddd-eeeeeeeeeeee', resealed, 'ARCHIVE_VERIFY_REPLAY_MISMATCH',
    )
  }, 90_000)

  it('rejects a normally ordered archive when a live recorded time changes which version the earlier order picks [DON-489]', async () => {
    const fixture = await createArchiveFixture((database) => {
      seedMovedMarker(database, '2026-08-29T11:40:00.000Z', '2026-08-29T11:50:00.000Z')
    })
    const { entries, header } = await readFixtureEntries(fixture)
    const resealed = await writeReencryptedAttack(fixture, header, 'normal-order', entries)
    // Save order still picks the second save on both sides, so only a
    // comparison under the earlier recorded-time order can see this change.
    const liveDatabase = new Database(fixture.databasePath)
    try {
      expect(liveDatabase.prepare(`UPDATE mission_object_versions
        SET recorded_at = '2026-08-29T11:55:00.000Z' WHERE id = 'version-1'`).run().changes).toBe(1)
    } finally {
      liveDatabase.close()
    }
    await expectRejectedWithoutPlaintext(
      fixture, 'cccccccc-cccc-4ccc-8ccc-eeeeeeeeeeee', resealed, 'ARCHIVE_VERIFY_REPLAY_MISMATCH',
    )
  }, 90_000)

  it('rejects a Replay proof that matches neither the current nor the earlier version order [DON-489]', async () => {
    const fixture = await createArchiveFixture(seedClockCorrectedMarker)
    const altered = [...SEALED_BEFORE_SAVE_ORDER_RANKING.slice(0, -1), 'a'.repeat(64)]
    const { resealed } = await resealWithReplayDigests(fixture, altered)
    await expectRejectedWithoutPlaintext(
      fixture, 'ffffffff-ffff-4fff-8fff-ffffffffffff', resealed, 'ARCHIVE_VERIFY_REPLAY_MISMATCH',
    )
  }, 90_000)

  it.each(Object.entries(SEALED_WITH_CLOCK_ORDERED_LIFECYCLE))(
    'still verifies an archive sealed by %s after a Pause and Resume clock correction [audit V5]', async (_build, digests) => {
      const fixture = await createArchiveFixture(seedClockCorrectedMission)
      const { resealed, currentDigests } = await resealWithReplayDigests(fixture, digests)
      expect(currentDigests).not.toEqual(digests)
      await expect(verifyMissionArchiveFile({
        request: verifyRequest(fixture, 'eeeeeeee-eeee-4eee-8eee-aaaaaaaaaaaa', resealed),
        passphraseBytes: Buffer.from(passphrase, 'utf8'),
        recoveryCodeBytes: Buffer.from(recoveryCode, 'utf8'),
        cancellationFlag: new Int32Array(new SharedArrayBuffer(4)),
      })).resolves.toMatchObject({
        replaySemantic: { samples: digests.map((semanticSha256) => ({ semanticSha256 })) },
      })
    }, 90_000)

  it.each(Object.entries(SEALED_WITH_CLOCK_ORDERED_LIFECYCLE))(
    'rejects an archive sealed by %s when the mission state Replay now shows differs in the live store [audit V5]', async (_build, digests) => {
      const fixture = await createArchiveFixture(seedClockCorrectedMission)
      const { resealed } = await resealWithReplayDigests(fixture, digests)
      // Clock order shows the unchanged Pause or Finish at every sample, so only
      // a comparison under the current order can see this changed Resume.
      const liveDatabase = new Database(fixture.databasePath)
      try {
        expect(liveDatabase.prepare(`UPDATE mission_events SET details_json = '{"reason":"changed"}'
          WHERE id = 'event-resumed'`).run().changes).toBe(1)
      } finally {
        liveDatabase.close()
      }
      await expectRejectedWithoutPlaintext(
        fixture, 'dddddddd-dddd-4ddd-8ddd-aaaaaaaaaaaa', resealed, 'ARCHIVE_VERIFY_REPLAY_MISMATCH',
      )
    }, 90_000)

  it('rejects a seal that mixes samples from two older orders [audit V5]', async () => {
    const fixture = await createArchiveFixture(seedClockCorrectedMission)
    const { resealed } = await resealWithReplayDigests(fixture, [
      ...SEALED_WITH_CLOCK_ORDERED_LIFECYCLE['release 13.9'].slice(0, 3),
      ...SEALED_WITH_CLOCK_ORDERED_LIFECYCLE['a build after DON-489'].slice(3),
    ])
    await expectRejectedWithoutPlaintext(
      fixture, 'ffffffff-ffff-4fff-8fff-aaaaaaaaaaaa', resealed, 'ARCHIVE_VERIFY_REPLAY_MISMATCH',
    )
  }, 90_000)

  it('rejects when the pinned live database replay diverges from the authenticated restored baseline', async () => {
    const fixture = await createArchiveFixture()
    const { entries, header } = await readFixtureEntries(fixture)
    const sealed = await writeReencryptedAttack(
      fixture,
      header,
      'pinned-live-replay-divergence',
      entries,
    )

    const liveDatabase = new Database(fixture.databasePath)
    try {
      liveDatabase.prepare(`INSERT INTO mission_object_versions (
        id, mission_id, object_type, object_id, version_sequence, operation,
        effective_at, recorded_at, completeness, state_json
      ) VALUES (?, 'mission-a', 'marker', ?, 1, 'created', ?, ?, 'complete', ?)`).run(
        'live-only-version',
        'live-only-marker',
        '2026-08-29T10:30:00.000Z',
        '2026-08-29T10:30:00.000Z',
        JSON.stringify({ id: 'live-only-marker', type: 'Clue' }),
      )
    } finally {
      liveDatabase.close()
    }

    await expectRejectedWithoutPlaintext(
      fixture,
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      sealed,
      'ARCHIVE_VERIFY_REPLAY_MISMATCH',
    )
  }, 90_000)

  it('rejects a restored request event with the wrong mission-lifecycle meaning', async () => {
    const fixture = await createArchiveFixture()
    const { entries, header } = await readFixtureEntries(fixture)
    const sqliteEntry = entries.find((entry) => entry.name === 'mission-store.sqlite')
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
    if (sqliteEntry === undefined || manifestEntry === undefined) {
      throw new Error('Fixture archive is missing its manifest or SQLite entry.')
    }

    const mutatedDatabasePath = path.join(fixture.userDataPath, 'wrong-request-type.sqlite')
    writeFileSync(mutatedDatabasePath, sqliteEntry.bytes)
    const mutatedDatabase = new Database(mutatedDatabasePath)
    mutatedDatabase.prepare(`UPDATE mission_events SET event_type = 'mission_archive_requested'
      WHERE id = ?`).run(requestEventId)
    mutatedDatabase.close()
    const mutatedSqliteBytes = readFileSync(mutatedDatabasePath)
    const manifest = parseCanonicalJson(manifestEntry.bytes, 'test manifest') as ArchiveManifest
    const changedManifestBytes = Buffer.from(canonicalJson({
      ...manifest,
      entries: manifest.entries.map((proof) => proof.name === 'mission-store.sqlite'
        ? {
            ...proof,
            sha256: createHash('sha256').update(mutatedSqliteBytes).digest('hex'),
            size_bytes: mutatedSqliteBytes.byteLength,
          }
        : proof),
    }), 'utf8')
    const attacked = await writeReencryptedAttack(
      fixture,
      header,
      'wrong-request-type',
      entries.map((entry) => {
        if (entry.name === 'manifest.json') return { ...entry, bytes: changedManifestBytes }
        if (entry.name === 'mission-store.sqlite') return { ...entry, bytes: mutatedSqliteBytes }
        return entry
      }),
    )

    await expectRejectedWithoutPlaintext(
      fixture,
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      attacked,
      'ARCHIVE_VERIFY_SCOPE_MISMATCH',
    )
  }, 90_000)

  it('rejects a re-encrypted SQLite row mutation even when its entry digest is updated', async () => {
    const fixture = await createArchiveFixture()
    const { entries, header } = await readFixtureEntries(fixture)
    const sqliteEntry = entries.find((entry) => entry.name === 'mission-store.sqlite')
    const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
    if (sqliteEntry === undefined || manifestEntry === undefined) {
      throw new Error('Fixture archive is missing its manifest or SQLite entry.')
    }

    const mutatedDatabasePath = path.join(fixture.userDataPath, 'mutated-archive.sqlite')
    writeFileSync(mutatedDatabasePath, sqliteEntry.bytes)
    const mutatedDatabase = new Database(mutatedDatabasePath)
    mutatedDatabase.prepare(`UPDATE mission_events SET details_json = ? WHERE id = ?`).run(
      JSON.stringify({ semantic_attack: 'valid-ciphertext-row-substitution' }),
      requestEventId,
    )
    mutatedDatabase.close()
    const mutatedSqliteBytes = readFileSync(mutatedDatabasePath)
    const manifest = parseCanonicalJson(manifestEntry.bytes, 'test manifest') as ArchiveManifest
    const changedManifest = {
      ...manifest,
      entries: manifest.entries.map((proof) => proof.name === 'mission-store.sqlite'
        ? {
            ...proof,
            sha256: createHash('sha256').update(mutatedSqliteBytes).digest('hex'),
            size_bytes: mutatedSqliteBytes.byteLength,
          }
        : proof),
    }
    const changedManifestBytes = Buffer.from(canonicalJson(changedManifest), 'utf8')
    const attackedEntries = entries.map((entry) => {
      if (entry.name === 'manifest.json') return { ...entry, bytes: changedManifestBytes }
      if (entry.name === 'mission-store.sqlite') return { ...entry, bytes: mutatedSqliteBytes }
      return entry
    })
    const attacked = await writeReencryptedAttack(
      fixture,
      header,
      'row-substitution',
      attackedEntries,
    )

    await expectRejectedWithoutPlaintext(
      fixture,
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      attacked,
      'ARCHIVE_VERIFY_SCOPE_MISMATCH',
    )
  }, 90_000)

  it.each(['metadata', 'legacy_gpx_backfill_state'])(
    'rejects self-consistent encrypted out-of-scope content in %s', async (tableName) => {
      const fixture = await createArchiveFixture()
      const { entries, header } = await readFixtureEntries(fixture)
      const sqliteEntry = entries.find((entry) => entry.name === 'mission-store.sqlite')!
      const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')!
      const databasePath = path.join(fixture.userDataPath, 'scope-attack.sqlite')
      writeFileSync(databasePath, sqliteEntry.bytes)
      const db = new Database(databasePath)
      if (tableName === 'metadata') db.prepare('INSERT INTO metadata VALUES (?, ?)').run('foreign-private-state', 'private')
      else db.exec("INSERT INTO legacy_gpx_backfill_state VALUES (1, 0, 0, '2026-08-29T19:00:00.000Z')")
      const { computeArchivedTableContentDigest } = require('../../electron/archive-inventory.cjs')
      const digest = computeArchivedTableContentDigest(db, { tableName, schemaVersion: 13 })
      db.close()
      const bytes = readFileSync(databasePath)
      const manifest = parseCanonicalJson(manifestEntry.bytes, 'test manifest') as ArchiveManifest
      const changed = { ...manifest,
        tables: (manifest.tables as readonly Record<string, unknown>[]).map((table) => table.table_name === tableName
          ? { ...table, row_count: digest.rowCount, content_sha256: digest.contentSha256 } : table),
        entries: manifest.entries.map((entry) => entry.name === 'mission-store.sqlite'
          ? { ...entry, sha256: createHash('sha256').update(bytes).digest('hex'), size_bytes: bytes.length } : entry),
      }
      const attacked = await writeReencryptedAttack(fixture, header, `scope-${tableName}`, entries.map((entry) =>
        entry.name === 'mission-store.sqlite' ? { ...entry, bytes }
          : entry.name === 'manifest.json' ? { ...entry, bytes: Buffer.from(canonicalJson(changed)) } : entry))
      await expectRejectedWithoutPlaintext(fixture, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        attacked, 'ARCHIVE_VERIFY_SCOPE_MISMATCH')
    }, 90_000)

  it('rejects excessive declared entries before allocating plaintext descriptors', async () => {
    const fixture = await createArchiveFixture()
    const { entries, header } = await readFixtureEntries(fixture)
    const original = entries.find((entry) => entry.name === 'manifest.json')!
    const manifest = parseCanonicalJson(original.bytes, 'test manifest') as ArchiveManifest
    const changed = { ...manifest, entries: Array.from({ length: 10_001 }, (_, index) => ({
      name: `attachments/${index}.bin`, sha256: 'a'.repeat(64), size_bytes: 1,
    })) }
    const attacked = await writeReencryptedAttack(fixture, header, 'entry-budget',
      entries.map((entry) => entry.name === 'manifest.json'
        ? { ...entry, bytes: Buffer.from(canonicalJson(changed)) } : entry))
    await expectRejectedWithoutPlaintext(fixture,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', attacked, 'ARCHIVE_VERIFY_LIMIT_EXCEEDED')
  }, 90_000)

  it('rejects a validly encrypted extra logical entry outside the closed manifest inventory', async () => {
    const fixture = await createArchiveFixture()
    const { entries, header } = await readFixtureEntries(fixture)
    const extraBytes = Buffer.from('undeclared semantic archive content', 'utf8')
    const attacked = await writeReencryptedAttack(
      fixture,
      header,
      'extra-entry-substitution',
      [...entries, { name: 'unexpected.bin', bytes: extraBytes }],
    )

    await expectRejectedWithoutPlaintext(
      fixture,
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      attacked,
      'ARCHIVE_VERIFY_ENTRY_MISMATCH',
    )
  }, 90_000)
})
