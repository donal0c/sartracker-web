'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')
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
async function observe(entry, previous, volume, unconfirmed, confirm) {
  const { source, root, hash, retired } = entry
  let stat
  try {
    stat = await fs.lstat(source, { bigint: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    if (!previous) return undefined
    if (volume.id !== previous.volume && volume.id !== confirm) {
      // Reconnecting never proves absence. Preserve an earlier confirmed loss. A
      // new loss needs the operator to identify this exact replacement location.
      if (previous.missing) return previous
      unconfirmed.set(root, { root, identity: volume.id })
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
  let value
  try {
    value = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    if (!(error instanceof SyntaxError)) throw error
    throw new Error('GPX source status is damaged. Check the profile and rescan.')
  }
  if (value?.version > 1) throw Object.assign(new Error('GPX source status requires a newer release.'), { code: 'NEWER' })
  if (value?.version !== 1 || !value.entries || value.check !== digest(JSON.stringify(value.entries))) {
    throw new Error('GPX source status could not be verified. Check the profile and rescan.')
  }
  return value
}

/** One snapshot per mission. Never hold the watch-settings queue across disk I/O. */
function createGpxSourceReader({ userDataPath, missionStore, watchedFolderStore, fileSystem }) {
  const active = new Set()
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
        if (!row.content_sha256) continue
        for (const source of [row.source_path, row.alias]) {
          if (!source) continue
          if (inputs.has(source)) {
            if (inputs.get(source).id !== row.id) throw new Error('GPX source identities conflict. Check the original files.')
            continue
          }
          const root = coveringWatch(source, watches)
          inputs.set(source, { source, root, id: row.id, hash: row.content_sha256, retired: row.retired_at,
            key: digest(JSON.stringify([row.id, source, row.content_sha256])) })
        }
      }
      const [mainRead, backupRead] = await Promise.allSettled([readCopy(file), readCopy(file + '.backup')])
      const copy = mainRead.status === 'fulfilled' ? mainRead.value : null
      const backup = backupRead.status === 'fulfilled' ? backupRead.value : null
      if (mainRead.status === 'rejected' && (mainRead.reason.code || !complete || !backup)) throw mainRead.reason
      if (backupRead.status === 'rejected' && (backupRead.reason.code || !complete || !copy)) throw backupRead.reason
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
        if (confirm && ![...volumes.values()].some(volume => volume.id === confirm)) {
          throw new Error('GPX folder changed again. Check the drive and rescan.')
        }
        // A bounded batch avoids both sequential drive latency and a stat storm.
        for (let i = 0; i < observations.length; i += 8) {
          await Promise.all(observations.slice(i, i + 8).map(async entry => {
            const result = entry.root && entry.id !== move?.id
              ? await observe(entry, previous[entry.key], volumes.get(entry.root), unconfirmed, confirm)
              : previous[entry.key]
            if (result) entries[entry.key] = result
          }))
        }
        for (const [root, volume] of volumes) {
          const latest = await identify(root)
          if (latest.id !== volume.id || latest.changed !== volume.changed) throw new Error('GPX folder changed during the scan. Retry.')
        }
        if (missionStore.gpxMoves.unfinished(missionId) !== move || revision !== watchedFolderStore.watchRevision() ||
          JSON.stringify(rows) !== JSON.stringify(missionStore.readGpxSourceRows(missionId, true))) {
          throw new Error('GPX watches or saved tracks changed. Rescan to verify sources.')
        }
        // An empty catalogue is no evidence that earlier observations should be forgotten.
        const ordered = observations.length
          ? Object.fromEntries(observations.filter(e => entries[e.key]).map(e => [e.key, entries[e.key]]))
          : previous
        const check = digest(JSON.stringify(ordered))
        const payload = { version: 1, check, entries: ordered }
        const persist = observations.length || copy || backup
        if (persist && check !== copy?.check) {
          await appendLineDurably(file + '.audit', { at: new Date().toISOString(), event: 'source_status_requested', check,
            previous: copy?.check, confirmedLocation: confirm, missing: observations.filter(e => entries[e.key]?.missing).map(e => e.key) })
          if (mainRead.status === 'rejected') await fs.rename(file, file + '.damaged-' + require('node:crypto').randomUUID())
          await writeJsonDurably(file, payload)
          await appendLineDurably(file + '.audit', { at: new Date().toISOString(), event: 'source_status_saved', check })
        }
        if (persist && check !== backup?.check) {
          if (backupRead.status === 'rejected') await fs.rename(file + '.backup', file + '.backup.damaged-' + require('node:crypto').randomUUID())
          await writeJsonDurably(file + '.backup', payload)
        }
      } else if (copy?.check !== backup?.check) {
        throw new Error('GPX source status backup is out of date. Rescan the watches.')
      }
      const returned = new Set()
      for (const { key, source, id, retired, root } of observations) {
        const entry = (complete ? entries : previous)[key]
        if (root && entry?.pending) unconfirmed.set(root, { root, identity: entry.pending })
        if (entry?.missing) sources[id].missingPaths.push(source)
        if (retired && entry?.retired === retired && entry.returned) returned.add(id)
      }
      const missing = Object.keys(sources).filter(id => !sources[id].retired && sources[id].paths.length === sources[id].missingPaths.length)
      const notice = [
        move ? 'GPX move incomplete. Reserved files skipped. Open Manage area folders and check ' + locations(move) : '',
        manual ? 'GPX manual recovery recorded. Check files before relying on them. Latest locations: ' + locations(manual) : '',
        unconfirmed.size ? 'GPX folder changed. Previous status retained. Verify the location in GPX groups and days.' : '',
        missing.length ? missing.length + (missing.length === 1 ? ' GPX track' : ' GPX tracks') + ' missing. Saved tracks stay off the map by default. Check watches and rescan, or review saved copies in GPX groups and days.' : '',
        returned.size ? 'Retired GPX files returned. Check Retired tracks and choose Restore if needed. ' +
          [...returned].slice(0, 3).map(id => sources[id].displayName).join(', ') : '',
      ].filter(Boolean).join(' ')
      const pendingGpxMove = move ? { token: move.token, source: move.source, target: move.target, root: move.root, holding: move.holding } : null
      const result = { gpxSources: sources, missingGpxIds: missing, returnedRetiredGpxIds: [...returned], gpxSourceWarning: notice || null,
        pendingGpxMove, unconfirmedGpxFolders: [...unconfirmed.values()] }
      const current = digest(JSON.stringify(result))
      return current === version ? { version } : { version: current, ...result }
    } catch (error) {
      const interrupted = missionStore.gpxMoves.unfinished(missionId)
      if (interrupted) {
        const { source, target, root, token, holding } = interrupted
        return { version: 'pending-' + token, pendingGpxMove: { source, target, root, token, holding },
          gpxSourceWarning: 'GPX source status uncertain. Move incomplete. Check the drive and locations: ' + locations(interrupted) }
      }
      throw error
    } finally {
      if (admitted) active.delete(missionId)
    }
  }
}

/** Only the local mission screen receives recovery paths. */
function locations(move) {
  return move.source + ' and ' + move.target + (move.holding ? '. Temporary file may be at ' + move.holding : '')
}

module.exports = { createGpxSourceReader }
