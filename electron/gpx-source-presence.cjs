'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { matchesGpxPath } = require('./gpx-area-scan.cjs')
const { readBoundedGpxSource } = require('./gpx-source-reader.cjs')
const { appendLineDurably, writeJsonDurably } = require('./gpx-watched-folder-store.cjs')

/** Machine-local observations are invalid if an import or its bytes changed. */
function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Treat an unmounted volume exposing an empty mount directory as a changed watch. */
async function identify(root) {
  const stat = await fs.lstat(root, { bigint: true })
  if (!stat.isDirectory() || !matchesGpxPath(root, await fs.realpath(root))) {
    throw new Error('GPX folder changed or redirected. Check the drive and rescan.')
  }
  return { dev: stat.dev, id: digest(JSON.stringify([root, String(stat.dev), String(stat.ino)])), changed: stat.ctimeNs }
}

/** A missing parent can mean a removed area. Check the nearest surviving ancestor. */
async function verifyAbsence(file, root, volume) {
  let parent = path.dirname(file)
  while (parent !== root) {
    let stat
    try {
      stat = await fs.lstat(parent, { bigint: true })
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      parent = path.dirname(parent)
      continue
    }
    if (!stat.isDirectory() || stat.dev !== volume.dev || !matchesGpxPath(parent, await fs.realpath(parent))) {
      throw new Error('GPX parent folder changed. Check the drive and rescan.')
    }
    break
  }
}

/** Only explicitly watched, complete evidence with a native path is eligible. */
function coveringWatch(source, watches) {
  if (!path.isAbsolute(source) || path.normalize(source) !== source || !/\.gpx$/iu.test(source)) return undefined
  const parent = path.dirname(source)
  if (watches.paths.includes(parent)) return parent
  const area = watches.areaRoot
  if (area && source.startsWith(area + path.sep)) return area
}

/** Never infer absence on the first observation or trust a return on its name alone. */
async function observe(entry, previous, volume, confirm) {
  const { source, root, hash, retired } = entry
  let stat
  try {
    stat = await fs.lstat(source, { bigint: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    // At upgrade, or after a drive change, only confirm losses already shown
    // for this exact location. Newly absent files require their own review.
    const confirmed = confirm === volume.id && previous?.pending === confirm
    if (volume.id !== previous?.volume && !confirmed) {
      if (retired || previous?.missing) return previous
      return { ...previous, pending: volume.id }
    }
    await verifyAbsence(source, root, volume)
    return { volume: volume.id, missing: true, retired }
  }
  if (!stat.isFile() || stat.dev !== volume.dev) throw new Error('A GPX source changed or uses another drive. Check the folder.')
  if (previous?.missing || (previous && volume.id !== previous.volume)) {
    if (digest(await readBoundedGpxSource(source, true)) !== hash) {
      throw new Error('Returned GPX file changed. Check the import issues and rescan.')
    }
  }
  return { volume: volume.id, missing: false, retired,
    returned: !!retired && (previous?.missing || (previous?.retired === retired && !!previous.returned)) }
}

/** A damaged local hint must never silently become an empty or authoritative baseline. */
async function readCopy(file) {
  let value, raw
  try {
    raw = await fs.readFile(file)
    value = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (!(error instanceof SyntaxError)) throw error
    throw Object.assign(new Error('Damaged status.'), { damaged: digest(raw) })
  }
  if (value?.version > 1) throw Object.assign(new Error('GPX source status requires a newer release.'), { code: 'NEWER' })
  if (value?.version !== undefined && value.version !== 1) {
    throw Object.assign(new Error('Unsupported GPX source status.'), { code: 'UNSUPPORTED' })
  }
  if (value?.version !== 1 || !value.entries || typeof value.entries !== 'object' ||
      Array.isArray(value.entries) || value.check !== digest(JSON.stringify(value.entries))) {
    throw Object.assign(new Error('Damaged status.'), { damaged: digest(raw) })
  }
  return value
}

/** Bind a repair to the two exact local copies shown to the operator. */
async function readPair(file, missionId) {
  const reads = await Promise.allSettled([readCopy(file), readCopy(file + '.backup')])
  const failed = reads.filter(result => result.status === 'rejected')
  const [copy, backup] = reads.map(result => result.status === 'fulfilled' ? result.value : null)
  const broken = failed.length > 0 || copy?.check !== backup?.check
  const repairToken = broken && failed.every(result => result.reason.damaged)
    ? digest(JSON.stringify([missionId, ...reads.map(result => result.value?.check ?? result.reason?.damaged)]))
    : null
  return { copy, backup, failed, broken, repairToken, reads }
}

/** Leave the original in place until the atomic replacement succeeds, even with no other mirror. */
async function preserveStatus(file) {
  const target = file + '.damaged-' + randomUUID()
  await fs.copyFile(file, target, fs.constants.COPYFILE_EXCL)
  const handle = await fs.open(target, 'r+')
  try { await handle.sync() } finally { await handle.close() }
}

/** One snapshot per mission. Never hold the watch-settings queue across disk I/O. */
function createGpxSourceReader({ userDataPath, missionStore, watchedFolderStore, fileSystem, logEvent }) {
  const active = new Set()
  const snapshots = new Map()
  // Serialize only the local mirror pair. Never queue a reader behind the drive scan.
  async function snapshot(id, work) {
    const request = (snapshots.get(id) ?? Promise.resolve()).then(work, work)
    snapshots.set(id, request)
    try { return await request } finally { if (snapshots.get(id) === request) snapshots.delete(id) }
  }
  return async (missionId, complete, version, scope, confirm) => {
    if (confirm !== undefined && (!complete || !/^[a-f0-9]{64}$/u.test(confirm))) throw new Error('Invalid GPX location confirmation.')
    if (typeof missionId !== 'string' || !missionId.trim() || missionId.length > 200 ||
      typeof complete !== 'boolean' || typeof version !== 'string' || version.length > 64) throw new Error('Invalid GPX source request.')
    if (complete && active.has(missionId)) throw new Error('GPX source check in progress. Try again when it finishes.')
    const admitted = complete
    if (admitted) active.add(missionId)
    try {
      const move = missionStore.gpxMoves.unfinished(missionId)
      const manual = missionStore.gpxMoves.manualRecovery(missionId)
      const pendingGpxMove = recoveryPaths(move)
      const moveNotice = [
        move ? 'GPX move incomplete. Reserved files skipped. Open Manage area folders and check ' + locations(move) : '',
        manualWarning(manual),
      ].filter(Boolean).join(' ')
      const file = path.join(userDataPath, 'gpx-presence-' + digest(missionId) + '.json')
      const watches = await watchedFolderStore.loadWatchedGpxFolders(missionId)
      if (complete && scope !== JSON.stringify([watches.paths, watches.areaRoot ?? null])) {
        throw new Error('GPX watches changed. Check the saved folder list and rescan.')
      }
      const revision = watchedFolderStore.watchRevision()
      const rows = missionStore.readGpxSourceRows(missionId, complete)
      const sources = Object.create(null)
      const inputs = new Map()
      for (const row of rows) {
        const record = sources[row.id] ??= { canonicalPath: row.source_path, paths: [row.source_path],
          missingPaths: [], retired: row.retired_at !== null, revision: row.revision_sequence,
          displayName: row.display_name, outingId: row.outing_id }
        if (row.alias) record.paths.push(row.alias)
        if (!row.content_sha256) {
          if (!record.retired && coveringWatch(row.source_path, watches)) record.unverifiable = true
        }
        for (const source of [row.source_path, row.alias]) {
          if (!source) continue
          if (inputs.has(source)) {
            if (inputs.get(source).id !== row.id) throw new Error('GPX source identities conflict. Check the original files.')
            continue
          }
          const root = row.content_sha256 ? coveringWatch(source, watches) : undefined
          inputs.set(source, { source, root, id: row.id, hash: row.content_sha256, retired: row.retired_at,
            key: digest(JSON.stringify([row.id, source, row.content_sha256])) })
        }
      }
      const { copy, backup, failed, broken, repairToken, reads } = await snapshot(missionId, () => readPair(file, missionId))
      const [mainRead, backupRead] = reads
      const newer = failed.some(result => result.reason.code === 'NEWER')
      const repair = complete && !!repairToken && repairToken === confirm
      if (broken && !repair) {
        // A read-only catalogue is safe even if no presence facts can be trusted.
        // The renderer must explicitly opt in to each saved copy for this session.
        const reason = newer ? 'GPX source status requires a newer release.'
          : failed.some(result => result.reason.code === 'UNSUPPORTED') ? 'Unsupported GPX source status. Use a compatible release.'
          : repairToken ? 'GPX source status damaged. Open GPX groups and days to repair file status.'
          : 'GPX source status unreadable. Check profile access before reopening.'
        const rows = Object.values(sources)
        for (const row of rows) row.unchecked = true
        const result = { repairToken, statusUnavailable: true, pendingGpxMove, gpxSources: sources, missingGpxIds: [], heldGpxIds: [], returnedRetiredGpxIds: [],
          unconfirmedGpxFolders: [], unverifiedGpxCount: rows.filter(row => !row.retired).length,
          gpxSourceWarning: [reason, moveNotice, 'Unverified tracks are off by default. Review saved copies in GPX groups and days.']
            .filter(Boolean).join(' ') }
        const current = digest(JSON.stringify(result))
        if (current === version) return { version }
        try {
          await logEvent?.({ level: 'warn', event: 'gpx_source_presence_failed', fields: { code: newer ? 'NEWER' : 'UNVERIFIED' } })
        } catch { /* The operator still receives the read-only status warning. */ }
        return { version: current, ...result }
      }
      const previous = copy?.entries ?? backup?.entries ?? {}
      const entries = Object.create(null)
      const observations = [...inputs.values()]
      const unconfirmed = new Map()
      // Read pre-release snapshots keyed by watch root without probing stopped watches.
      for (const entry of observations) {
        const { id, source, root, hash, key } = entry
        if (previous[key] || !root) continue
        const old = previous[digest(JSON.stringify([id, source, hash, root]))]
        if (old) previous[key] = old
      }
      if (complete) {
        const volumes = new Map()
        for (const { root } of observations) {
          if (!root || volumes.has(root)) continue
          fileSystem.assertWatchableGpxDirectory(root)
          volumes.set(root, await identify(root))
        }
        if (confirm && !repair && ![...volumes.values()].some(volume => volume.id === confirm)) {
          throw new Error('GPX folder changed again. Check the drive and rescan.')
        }
        // A bounded batch avoids both sequential drive latency and a stat storm.
        for (let i = 0; i < observations.length; i += 8) {
          await Promise.all(observations.slice(i, i + 8).map(async entry => {
            // After damage, keep confirmed losses and require original bytes for any return.
            const prior = previous[entry.key]
            const baseline = repair && !prior?.missing ? { held: true } : prior
            const result = entry.root && entry.id !== move?.id
              ? await observe(entry, baseline, volumes.get(entry.root), repair ? undefined : confirm)
              : baseline
            if (result) entries[entry.key] = result
          }))
        }
        for (const [root, volume] of volumes) {
          const latest = await identify(root)
          if (latest.id !== volume.id || latest.changed !== volume.changed) throw new Error('GPX folder changed during the scan. Retry.')
        }
        // Colour and day assignments do not change file identity or retirement.
        // Publish the latest revision and outing without restarting drive reads.
        const latestRows = missionStore.readGpxSourceRows(missionId, true)
        if (missionStore.gpxMoves.unfinished(missionId) !== move || revision !== watchedFolderStore.watchRevision() || rows.length !== latestRows.length ||
          rows.some((row, i) => row.id !== latestRows[i].id || row.source_path !== latestRows[i].source_path ||
            row.alias !== latestRows[i].alias || row.content_sha256 !== latestRows[i].content_sha256 ||
            (row.retired_at !== null && row.retired_at !== latestRows[i].retired_at))) {
          throw new Error('GPX watches or saved tracks changed. Rescan to verify sources.')
        }
        for (const row of latestRows) Object.assign(sources[row.id], { revision: row.revision_sequence,
          outingId: row.outing_id, displayName: row.display_name, retired: row.retired_at !== null })
        // An empty catalogue is no evidence that earlier observations should be forgotten.
        const ordered = observations.length
          ? Object.fromEntries(observations.filter(e => entries[e.key]).map(e => [e.key, entries[e.key]]))
          : previous
        const check = digest(JSON.stringify(ordered))
        const payload = { version: 1, check, entries: ordered }
        const persist = repair || observations.length || copy || backup
        if (persist && (check !== copy?.check || check !== backup?.check)) await snapshot(missionId, async () => {
          const current = await readPair(file, missionId)
          if (current.repairToken !== repairToken || current.copy?.check !== copy?.check ||
              current.backup?.check !== backup?.check || current.broken !== broken) {
            throw new Error('GPX status changed during the scan. Reopen GPX groups before continuing.')
          }
          if (check !== copy?.check) {
            await appendLineDurably(file + '.audit', { at: new Date().toISOString(), event: 'source_status_requested', check,
              previous: copy?.check, confirmedLocation: confirm, missing: observations.filter(e => entries[e.key]?.missing).map(e => e.key) })
            if (repair && (copy || mainRead.status === 'rejected')) await preserveStatus(file)
            await writeJsonDurably(file, payload)
            await appendLineDurably(file + '.audit', { at: new Date().toISOString(), event: 'source_status_saved', check })
          }
          if (check !== backup?.check) {
            if (repair && (backup || backupRead.status === 'rejected')) await preserveStatus(file + '.backup')
            await writeJsonDurably(file + '.backup', payload)
          }
        })
      }
      const returned = new Set()
      const held = new Set()
      const verified = new Set()
      for (const { key, source, id, retired, root } of observations) {
        const entry = (complete ? entries : previous)[key]
        if (!sources[id].retired) {
          if (entry?.held) held.add(id)
          if (entry?.volume && !entry.missing && !entry.pending && !entry.held) verified.add(id)
          if (root && !entry) sources[id].unchecked = true
          if (entry?.pending) (sources[id].pendingPaths ??= []).push(source)
          if (root && entry?.pending) unconfirmed.set(root, { root, identity: entry.pending })
          if (entry?.missing) sources[id].missingPaths.push(source)
          else if (!root || !entry || entry.pending) (sources[id].uncheckedPaths ??= []).push(source)
        }
        if (retired && entry?.retired === retired && entry.returned) returned.add(id)
      }
      const missing = Object.keys(sources).filter(id => !sources[id].retired && sources[id].paths.length === sources[id].missingPaths.length)
      const heldGpxIds = [...held].filter(id => !verified.has(id))
      for (const id of heldGpxIds) sources[id].unchecked = true
      for (const row of Object.values(sources)) {
        if (row.missingPaths.length && row.uncheckedPaths?.length) row.unchecked = true
      }
      const unverified = Object.values(sources).filter(row => !row.retired && (row.unverifiable || row.pendingPaths || row.unchecked)).length
      const notice = [
        moveNotice,
        heldGpxIds.length ? 'Some repaired tracks are unverified and off by default. Watch their original folders or choose saved copies.' : '',
        unverified ? 'GPX files unverified for ' + unverified + (unverified === 1 ? ' track.' : ' tracks.') +
          ' Saved tracks may still appear on the map. Check GPX groups and days.' : '',
        unconfirmed.size ? 'GPX folder changed or files were already absent. Verify the location before confirming.' : '',
        Object.values(sources).some(row => !row.retired && row.unchecked) ? 'Check all recorded paths, including copies outside watches.' : '',
        Object.values(sources).some(row => row.unverifiable) ? 'Older tracks lack file fingerprints. Check the original files manually.' : '',
        missing.length ? missing.length + (missing.length === 1 ? ' GPX track' : ' GPX tracks') + ' missing. Saved tracks stay off the map by default. Check watches and rescan, or review saved copies in GPX groups and days.' : '',
        returned.size ? 'Retired GPX files returned. Check Retired tracks and choose Restore if needed. ' +
          [...returned].slice(0, 3).map(id => sources[id].displayName).join(', ') : '',
      ].filter(Boolean).join(' ')
      const result = { statusUnavailable: false, pendingGpxMove, repairToken: null, heldGpxIds, gpxSources: sources, missingGpxIds: missing, returnedRetiredGpxIds: [...returned], gpxSourceWarning: notice || null,
        unconfirmedGpxFolders: [...unconfirmed.values()], unverifiedGpxCount: unverified }
      const current = digest(JSON.stringify(result))
      return current === version ? { version } : { version: current, ...result }
    } finally {
      if (admitted) active.delete(missionId)
    }
  }
}

/** Only the local mission screen receives recovery paths. */
function locations(move) {
  return move.source + ' and ' + move.target + (move.holding ? '. Temporary file may be at ' + move.holding : '')
}

/** Project recovery controls without transferring the full internal file journal. */
function recoveryPaths(move) {
  return move ? { token: move.token, source: move.source, target: move.target, root: move.root, holding: move.holding } : null
}

/** Later manual decisions cannot clear earlier, still unresolved locations. */
function manualWarning(records) {
  return records?.length ? 'GPX manual recovery recorded. Check files before relying on them. ' +
    records.map((plan, index) => (index + 1) + '. ' + locations(plan)).join(' ') : ''
}

/** Even a failed status read must leave the local recovery decision accessible. */
function failedMoveStatus(missionStore, missionId, reason) {
  const move = missionStore.gpxMoves.unfinished(missionId)
  const manual = manualWarning(missionStore.gpxMoves.manualRecovery(missionId))
  if (!move && !manual) return null
  return { version: '', pendingGpxMove: recoveryPaths(move),
    sourceReadError: [reason, move && 'Move incomplete. Open Manage area folders and check ' + locations(move), manual]
      .filter(Boolean).join(' ') }
}

module.exports = { createGpxSourceReader, failedMoveStatus }
