'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const Database = require('better-sqlite3')
const {
  listArchiveInventoryForSchema,
  storeSchemaMatchesArchiveFormat,
} = require('./archive-inventory.cjs')
const {
  readCurrentMissionFinalizationBoundary,
  readMissionFinalizationBoundaryByEpoch,
  readV2MissionFinalizationBoundaryByArchiveId,
} = require('./mission-finalization-boundary.cjs')

const SKIPPED_TABLES = new Set([
  'metadata',
  'mission_archives',
  'mission_archive_supplements',
  'mission_cleanup_journal',
  'mission_events',
  'missions',
  'mission_finalization_fences',
])

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const SHA256 = /^[0-9a-f]{64}$/u
const SNAPSHOT_IDENTITY_KEYS = ['dev', 'ino', 'sizeBytes']

/** Stable archive rehydration failure with no reflected path or mission data. */
class ArchiveRehydrateError extends Error {
  /** Creates one bounded rehydration error. */
  constructor(code, message) {
    super(message)
    this.name = 'ArchiveRehydrateError'
    this.code = code
  }
}

/** Quotes one inventory-controlled SQLite identifier. */
function quoteIdentifier(value) {
  if (typeof value !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/u.test(value)) {
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_SCOPE_INVALID',
      'Archive correction snapshot contains an unsafe schema identifier.',
    )
  }
  return `"${value}"`
}

/** Validates the private correction snapshot path before it reaches SQLite. */
function normalizeSnapshotPath(value) {
  if (typeof value !== 'string' || value.length < 1
    || Buffer.byteLength(value, 'utf8') > 8_192 || value.includes('\0')
    || !path.isAbsolute(value) || path.resolve(value) !== value) {
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_REQUEST_INVALID',
      'Archive correction snapshot path is invalid.',
    )
  }
  let stat
  try {
    stat = fs.lstatSync(value)
  } catch {
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_SNAPSHOT_UNAVAILABLE',
      'The verified archive correction snapshot is unavailable.',
    )
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_SNAPSHOT_UNAVAILABLE',
      'The verified archive correction snapshot is not a regular private file.',
    )
  }
  return value
}

/** Validates the worker-pinned identity and digest required for correction restore. */
function normalizeExpectedSnapshotProof(identity, sha256) {
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)
    || Object.keys(identity).sort().join(',') !== SNAPSHOT_IDENTITY_KEYS.join(',')
    || !Number.isSafeInteger(identity.dev) || identity.dev < 0
    || !Number.isSafeInteger(identity.ino) || identity.ino < 1
    || !Number.isSafeInteger(identity.sizeBytes) || identity.sizeBytes < 1
    || !SHA256.test(sha256 ?? '')) {
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_REQUEST_INVALID',
      'Archive correction snapshot proof is invalid.',
    )
  }
  return Object.freeze({
    identity: Object.freeze({
      dev: identity.dev,
      ino: identity.ino,
      sizeBytes: identity.sizeBytes,
    }),
    sha256,
  })
}

/** Re-authenticates one private snapshot file immediately before SQLite opens it. */
function assertSnapshotProof(snapshotPath, proof) {
  let handle
  try {
    handle = fs.openSync(snapshotPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const stat = fs.fstatSync(handle)
    if (!stat.isFile() || stat.nlink !== 1
      || stat.dev !== proof.identity.dev
      || stat.ino !== proof.identity.ino
      || stat.size !== proof.identity.sizeBytes) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
        'The verified archive correction snapshot changed before restore.',
      )
    }
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let offset = 0
    while (offset < stat.size) {
      const bytesRead = fs.readSync(handle, chunk, 0, Math.min(chunk.length, stat.size - offset), offset)
      if (bytesRead < 1) {
        throw new ArchiveRehydrateError(
          'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
          'The verified archive correction snapshot ended before its pinned size.',
        )
      }
      hash.update(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    if (hash.digest('hex') !== proof.sha256) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
        'The verified archive correction snapshot digest changed before restore.',
      )
    }
  } catch (error) {
    if (error instanceof ArchiveRehydrateError) throw error
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_SNAPSHOT_UNAVAILABLE',
      'The verified archive correction snapshot is unavailable.',
    )
  } finally {
    if (handle !== undefined) {
      try { fs.closeSync(handle) } catch {}
    }
  }
}

/** Copies one authenticated snapshot from its pinned descriptor into a private restore file. */
function copyVerifiedSnapshot(snapshotPath, proof) {
  const temporaryPath = `${snapshotPath}.rehydrate-${randomUUID()}`
  let sourceHandle
  let targetHandle
  let completed = false
  try {
    sourceHandle = fs.openSync(snapshotPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    const sourceStat = fs.fstatSync(sourceHandle)
    if (!sourceStat.isFile() || sourceStat.nlink !== 1
      || sourceStat.dev !== proof.identity.dev
      || sourceStat.ino !== proof.identity.ino
      || sourceStat.size !== proof.identity.sizeBytes) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
        'The verified archive correction snapshot changed before its private copy was made.',
      )
    }
    const capacity = fs.statfsSync(path.dirname(snapshotPath))
    const availableBytes = capacity.bavail * capacity.bsize
    if (!Number.isSafeInteger(availableBytes)
      || availableBytes < sourceStat.size + 64 * 1024 * 1024) {
      throw new ArchiveRehydrateError('ARCHIVE_REHYDRATE_SNAPSHOT_UNAVAILABLE',
        'Archive correction requires more free disk space for its private snapshot copy.')
    }
    targetHandle = fs.openSync(
      temporaryPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
        | (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    )
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(1024 * 1024)
    let offset = 0
    while (offset < sourceStat.size) {
      const bytesRead = fs.readSync(
        sourceHandle,
        chunk,
        0,
        Math.min(chunk.length, sourceStat.size - offset),
        offset,
      )
      if (bytesRead < 1) {
        throw new ArchiveRehydrateError(
          'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
          'The verified archive correction snapshot ended before its pinned size.',
        )
      }
      hash.update(chunk.subarray(0, bytesRead))
      fs.writeSync(targetHandle, chunk, 0, bytesRead)
      offset += bytesRead
    }
    if (hash.digest('hex') !== proof.sha256) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
        'The verified archive correction snapshot digest changed before its private copy was made.',
      )
    }
    fs.fsyncSync(targetHandle)
    fs.closeSync(targetHandle)
    targetHandle = undefined
    const copied = fs.statSync(temporaryPath)
    if (!copied.isFile() || copied.nlink !== 1 || copied.size !== proof.identity.sizeBytes) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
        'The private archive correction snapshot copy is invalid.',
      )
    }
    fs.chmodSync(temporaryPath, 0o400)
    completed = true
    return temporaryPath
  } catch (error) {
    if (error instanceof ArchiveRehydrateError) throw error
    const failure = new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_SNAPSHOT_UNAVAILABLE',
      'The verified archive correction snapshot is unavailable.',
    )
    failure.cause = error
    throw failure
  } finally {
    if (targetHandle !== undefined) {
      try { fs.closeSync(targetHandle) } catch {}
    }
    if (sourceHandle !== undefined) {
      try { fs.closeSync(sourceHandle) } catch {}
    }
    if (!completed) {
      try { fs.rmSync(temporaryPath, { force: true }) } catch {}
    }
  }
}

/** Reads columns from one attached snapshot table. */
function tableColumns(database, schema, tableName) {
  return database.prepare(`PRAGMA ${schema}.table_info(${quoteIdentifier(tableName)})`)
    .all()
    .map((column) => column.name)
}

/** Returns true when a table has one named column. */
function hasColumn(database, schema, tableName, columnName) {
  return tableColumns(database, schema, tableName).includes(columnName)
}

/** Builds a mission-scoped source selection for every declared archive table. */
function sourceSelection(database, tableName, missionId) {
  if (hasColumn(database, 'correction_snapshot', tableName, 'mission_id')) {
    return Object.freeze({
      whereSql: 'archive_row."mission_id" = ?',
      parameters: [missionId],
    })
  }
  if (tableName === 'gpx_evidence_points' || tableName === 'gpx_evidence_rejections') {
    return Object.freeze({
      whereSql: `EXISTS (
        SELECT 1 FROM correction_snapshot."gpx_import_revisions" AS revision
        WHERE revision.import_id = archive_row.import_id
          AND revision.revision_sequence = archive_row.revision_sequence
          AND revision.mission_id = ?
      )`,
      parameters: [missionId],
    })
  }
  if (tableName === 'search_pass_evidence_links') {
    return Object.freeze({
      whereSql: `EXISTS (
        SELECT 1 FROM correction_snapshot."search_passes" AS pass
        WHERE pass.id = archive_row.pass_id AND pass.mission_id = ?
      )`,
      parameters: [missionId],
    })
  }
  if (tableName === 'legacy_event_provenance_quarantine') {
    return Object.freeze({
      whereSql: `EXISTS (
        SELECT 1 FROM correction_snapshot."legacy_event_provenance_quarantine_missions" AS reference
        WHERE reference.table_name = archive_row.table_name
          AND reference.source_rowid = archive_row.source_rowid
          AND reference.mission_id = ?
      )`,
      parameters: [missionId],
    })
  }
  if (tableName === 'legacy_gpx_backfill_quarantine') {
    return Object.freeze({
      whereSql: `EXISTS (
        SELECT 1 FROM correction_snapshot."gpx_track_imports" AS import_row
        WHERE import_row.rowid = archive_row.source_rowid AND import_row.mission_id = ?
      )`,
      parameters: [missionId],
    })
  }
  throw new ArchiveRehydrateError(
    'ARCHIVE_REHYDRATE_SCOPE_INVALID',
    'Archive correction snapshot contains a table without a mission-scoped disposition.',
  )
}

/** Orders mission tables parent-before-child using the live schema foreign keys. */
function orderTables(database, tables) {
  const candidates = new Set(tables)
  const dependencies = new Map(tables.map((table) => [table, new Set()]))
  for (const table of tables) {
    for (const foreignKey of database.prepare(`PRAGMA foreign_key_list(${quoteIdentifier(table)})`).all()) {
      if (candidates.has(foreignKey.table) && foreignKey.table !== table) {
        dependencies.get(table).add(foreignKey.table)
      }
    }
  }
  const ordered = []
  while (dependencies.size > 0) {
    const ready = [...dependencies.entries()]
      .filter(([, parents]) => parents.size === 0)
      .map(([table]) => table)
      .sort()
    if (ready.length === 0) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SCHEMA_CYCLE',
        'Archive correction snapshot tables contain an unsafe foreign-key cycle.',
      )
    }
    for (const table of ready) {
      ordered.push(table)
      dependencies.delete(table)
    }
    for (const parents of dependencies.values()) {
      for (const table of ready) parents.delete(table)
    }
  }
  return ordered
}

/** Rebuilds derived indexes that are needed immediately by live Review/Replay. */
function rebuildDerivedMissionState(database, missionId) {
  database.prepare('DELETE FROM mission_replay_position_day_counts WHERE mission_id = ?')
    .run(missionId)
  database.prepare(`INSERT INTO mission_replay_position_day_counts (
      mission_id, device_id, known_day, position_count
    ) SELECT mission_id, device_id,
      substr(MAX(timestamp, received_at, COALESCE(timestamp_provenance_recorded_at, received_at)), 1, 10),
      COUNT(*)
    FROM positions
    WHERE mission_id = ? AND timestamp_source = 'fix' AND received_at IS NOT NULL
    GROUP BY mission_id, device_id,
      substr(MAX(timestamp, received_at, COALESCE(timestamp_provenance_recorded_at, received_at)), 1, 10)`)
    .run(missionId)
  database.prepare('DELETE FROM ingest_anomaly_devices WHERE mission_id = ?').run(missionId)
  database.prepare('DELETE FROM ingest_anomaly_mission_health WHERE mission_id = ?').run(missionId)
  database.prepare(`
    INSERT INTO ingest_anomaly_devices (
      mission_id, device_id, conflict_count, rejected_count
    )
    SELECT mission_id, device_id,
      SUM(CASE WHEN kind = 'conflict' THEN 1 ELSE 0 END),
      SUM(CASE WHEN kind = 'rejected' THEN 1 ELSE 0 END)
    FROM ingest_anomalies WHERE mission_id = ? AND device_id IS NOT NULL
    GROUP BY mission_id, device_id`).run(missionId)
  database.prepare(`
    INSERT INTO ingest_anomaly_mission_health (
      mission_id, conflict_count, rejected_count, affected_device_count
    )
    SELECT mission_id,
      SUM(CASE WHEN kind = 'conflict' THEN 1 ELSE 0 END),
      SUM(CASE WHEN kind = 'rejected' THEN 1 ELSE 0 END),
      COUNT(DISTINCT device_id)
    FROM ingest_anomalies WHERE mission_id = ?
    GROUP BY mission_id`).run(missionId)
  database.prepare(`INSERT INTO mission_replay_generations (mission_id, generation)
    VALUES (?, 1) ON CONFLICT(mission_id) DO UPDATE SET generation = generation + 1`).run(missionId)
}

/** Restores one verified archive snapshot into an emptied archived mission namespace. */
function rehydrateMissionFromSnapshot(input) {
  const missionId = input?.missionId
  const archiveId = input?.archiveId
  if (typeof missionId !== 'string' || missionId.length < 1 || missionId.length > 200
    || typeof archiveId !== 'string' || !UUID_V4.test(archiveId)
    || (input.finalizedEpoch !== undefined
      && (!Number.isSafeInteger(input.finalizedEpoch) || input.finalizedEpoch < 1))) {
    throw new ArchiveRehydrateError(
      'ARCHIVE_REHYDRATE_REQUEST_INVALID',
      'Archive correction identity is invalid.',
    )
  }
  const snapshotPath = normalizeSnapshotPath(input.snapshotPath)
  const snapshotProof = normalizeExpectedSnapshotProof(
    input.expectedIdentity,
    input.expectedSha256,
  )
  const verifiedSnapshotPath = copyVerifiedSnapshot(snapshotPath, snapshotProof)
  try {
    const schemaVersion = input.schemaVersion
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_REQUEST_INVALID',
        'Archive correction schema identity is invalid.',
      )
    }
    const database = input.db
    if (database === null || typeof database?.prepare !== 'function'
      || typeof database?.transaction !== 'function') {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_REQUEST_INVALID',
        'Archive correction live store is invalid.',
      )
    }
    if (input.onRestored !== undefined && typeof input.onRestored !== 'function') {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_REQUEST_INVALID',
        'Archive correction completion callback is invalid.',
      )
    }
    const currentBoundary = input.finalizedEpoch === undefined
      ? null
      : readCurrentMissionFinalizationBoundary(database, { missionId, archiveId })
    if (input.finalizedEpoch !== undefined
      && currentBoundary?.eventRowid !== input.finalizedEpoch) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_EPOCH_CHANGED',
        'Mission finalization changed before archive correction restore could start.',
      )
    }

    let snapshot
    let snapshotStoreSchema
    try {
    snapshot = new Database(verifiedSnapshotPath, { readonly: true, fileMustExist: true })
    snapshot.pragma('query_only = ON')
    const integrity = snapshot.pragma('integrity_check', { simple: true })
    snapshotStoreSchema = Number(snapshot.prepare(
      "SELECT value FROM metadata WHERE key = 'schema_version'",
    ).get()?.value)
    const mission = snapshot.prepare('SELECT id, status FROM missions WHERE id = ?').get(missionId)
    const missionCount = Number(snapshot.prepare('SELECT COUNT(*) AS count FROM missions').get().count)
    const finalized = currentBoundary?.containerVersion === 2
      ? readV2MissionFinalizationBoundaryByArchiveId(snapshot, {
          missionId,
          archiveId: currentBoundary.finalizationArchiveId,
        })
      : input.finalizedEpoch === undefined
        ? readV2MissionFinalizationBoundaryByArchiveId(snapshot, { missionId, archiveId })
        : readMissionFinalizationBoundaryByEpoch(snapshot, {
            missionId,
            eventRowid: input.finalizedEpoch,
          })
    const finalizedDetails = finalized?.details
    const finalizationIdentityMatches = currentBoundary === null
      ? finalized?.finalizationArchiveId === archiveId
        && finalized?.containerVersion === 2
      : finalized?.eventId === currentBoundary.eventId
        && finalized?.finalizationArchiveId === currentBoundary.finalizationArchiveId
        && finalized?.containerVersion === currentBoundary.containerVersion
        && finalized?.cleanupMembershipGeneration
          === currentBoundary.cleanupMembershipGeneration
    if (integrity !== 'ok' || !storeSchemaMatchesArchiveFormat(snapshotStoreSchema, schemaVersion)
      || mission?.id !== missionId
      || mission.status !== 'finalized' || missionCount !== 1
      || !finalizationIdentityMatches
      || (finalized?.containerVersion === 2 && (
        finalizedDetails?.container_version !== 2
        || finalizedDetails?.archive_relative_path
          !== `${finalized.finalizationArchiveId}.sararch`
      ))) {
      throw new ArchiveRehydrateError(
        'ARCHIVE_REHYDRATE_SNAPSHOT_INVALID',
        'The verified archive correction snapshot failed identity validation.',
      )
    }
  } finally {
    snapshot?.close()
  }

    // SQLite consumes only the worker-owned, read-only copy authenticated above;
    // a later staging-path mutation or substitution cannot change these bytes.
    database.prepare('ATTACH DATABASE ? AS correction_snapshot').run(verifiedSnapshotPath)
    let workError
    try {
      const inventory = listArchiveInventoryForSchema(schemaVersion)
      const declaredNames = inventory.map((entry) => entry.tableName)
      const snapshotNames = database.prepare(`SELECT name FROM correction_snapshot.sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all().map((row) => row.name)
      const declaredSet = new Set(declaredNames)
      const snapshotSet = new Set(snapshotNames)
      const missing = declaredNames.find((tableName) => !snapshotSet.has(tableName))
      const undeclared = snapshotNames.find((tableName) => !declaredSet.has(tableName))
      if (missing !== undefined || undeclared !== undefined) {
        throw new ArchiveRehydrateError(
          'ARCHIVE_REHYDRATE_SCHEMA_INVALID',
          'Archive correction snapshot inventory does not exactly match the migrated schema.',
        )
      }
      const declarations = inventory
        .filter((entry) => !SKIPPED_TABLES.has(entry.tableName)
          && (entry.decision === 'mission_rows' || entry.decision === 'global_rows'))
        .map((entry) => entry.tableName)
      const ordered = orderTables(database, declarations)
      const transaction = database.transaction(() => {
        const currentMission = database.prepare('SELECT status FROM missions WHERE id = ?')
          .get(missionId)
        if (currentMission?.status !== 'finalized') {
          throw new ArchiveRehydrateError(
            'ARCHIVE_REHYDRATE_EPOCH_CHANGED',
            'Mission finalization changed before archive correction restore could start.',
          )
        }
        for (const tableName of ordered) {
          const sourceColumns = tableColumns(database, 'correction_snapshot', tableName)
          // Earlier snapshots have no recorded marker source reference.
          const destinationColumns = tableColumns(database, 'main', tableName).filter(
            (column) => sourceColumns.includes(column) || !(
              (snapshotStoreSchema < 15 && tableName === 'markers' && column === 'entered_irish_grid_ref')
              || (snapshotStoreSchema < 17 && tableName === 'markers' && column === 'received_day_id')
              || (snapshotStoreSchema < 17 && tableName === 'drawings' && column === 'search_day_ids_json')
            ),
          )
          if (destinationColumns.length === 0 || sourceColumns.length === 0
            || destinationColumns.some((column) => !sourceColumns.includes(column))) {
            throw new ArchiveRehydrateError(
              'ARCHIVE_REHYDRATE_SCHEMA_INVALID',
              'Archive correction snapshot schema does not match the live store.',
            )
          }
          const columns = destinationColumns.map(quoteIdentifier)
          const selection = sourceSelection(database, tableName, missionId)
          const existing = database.prepare(`SELECT COUNT(*) AS count FROM main.${quoteIdentifier(tableName)} AS archive_row WHERE ${selection.whereSql}`)
            .get(...selection.parameters).count
          if (Number(existing) !== 0) {
            throw new ArchiveRehydrateError(
              'ARCHIVE_REHYDRATE_LIVE_ROWS_PRESENT',
              'Live mission rows are present; archive correction restore refused to overwrite them.',
            )
          }
          database.prepare(`INSERT INTO main.${quoteIdentifier(tableName)} (${columns.join(', ')})
            SELECT ${columns.join(', ')} FROM correction_snapshot.${quoteIdentifier(tableName)} AS archive_row
            WHERE ${selection.whereSql}`).run(...selection.parameters)
        }
        rebuildDerivedMissionState(database, missionId)
        input.onRestored?.()
      })
      transaction.immediate()
    } catch (error) {
      workError = error
      throw error
    } finally {
      try { database.exec('DETACH DATABASE correction_snapshot') } catch (error) {
        if (workError === undefined) {
          const failure = new ArchiveRehydrateError('ARCHIVE_REHYDRATE_CLEANUP_REQUIRED',
            'Archive correction database cleanup could not be confirmed.')
          failure.cause = error
          throw failure
        }
        if (workError instanceof Error && Object.isExtensible(workError)) {
          workError.cause = new AggregateError([workError.cause, error].filter(Boolean),
            'Archive correction also failed to detach its snapshot.')
        }
      }
    }
    return Object.freeze({ missionId, archiveId })
  } finally {
    try { fs.chmodSync(verifiedSnapshotPath, 0o600) } catch {}
    try { fs.rmSync(verifiedSnapshotPath, { force: true }) } catch {}
  }
}

module.exports = {
  ArchiveRehydrateError,
  rehydrateMissionFromSnapshot,
}
