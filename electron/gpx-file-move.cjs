'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID, subtle } = require('node:crypto')
const { readBoundedGpxSource } = require('./gpx-source-reader.cjs')
const { matchesGpxPath } = require('./gpx-area-scan.cjs')
const { allowedName } = require('./gpx-area-folders.cjs')

const changed = 'GPX file or folder changed. Check both locations and preview again.'
const occupied = 'That name is already in use. No file was overwritten.'
const unsupported = 'Cannot move safely on this drive. Keep the original, copy to a free name, verify it and rescan.'

/** ENOENT alone means absent. Never overwrite an unreadable destination. */
async function stat(file) {
  try { return await fs.lstat(file, { bigint: true }) }
  catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

/** Inode reuse is possible. Also bind the initial preview to the change time and actual bytes. */
function identity(value) {
  return String(value.dev) + ':' + String(value.ino) + ':' + String(value.birthtimeNs)
}

/** Refuse ancestor redirects, unavailable volumes and substituted folders. */
async function directory(folder) {
  const info = await stat(folder)
  if (!info?.isDirectory() || !info.ino || !matchesGpxPath(folder, await fs.realpath(folder))) throw new Error(changed)
  return identity(info)
}

/** The same hard-linked inode need not be reread through every name. */
async function verifyIdentity(file, plan, links, stamp) {
  const info = await stat(file)
  if (!info?.isFile() || identity(info) !== plan.fileId || Number(info.nlink) !== links ||
    (stamp && String(info.ctimeNs) !== stamp) || !matchesGpxPath(file, await fs.realpath(file))) throw new Error(changed)
  return info
}

/** Read once at each custody boundary. Digest large files off the main thread. */
async function verifyFile(file, plan, links) {
  const before = await verifyIdentity(file, plan, links)
  const bytes = await readBoundedGpxSource(file, true)
  const hash = Buffer.from(await subtle.digest('SHA-256', bytes)).toString('hex')
  const after = await stat(file)
  if (hash !== plan.hash || !after?.isFile() || identity(after) !== plan.fileId ||
    after.ctimeNs !== before.ctimeNs || after.nlink !== before.nlink) throw new Error(changed)
  return { stamp: String(after.ctimeNs), bytes }
}

/** Flush directory changes before advancing the durable move record. */
async function flush(folder) {
  const handle = await fs.open(folder, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

/** Only saved, complete, active evidence under the selected recursive watch may move. */
function checkTrack(db, plan) {
  const row = db.prepare(`SELECT source_path, content_sha256 FROM gpx_track_imports t
    WHERE mission_id = ? AND id = ? AND revision_sequence = ? AND retired_at IS NULL
      AND import_state = 'complete' AND (source_path = ? OR EXISTS (
        SELECT 1 FROM gpx_import_aliases a WHERE a.mission_id = t.mission_id
        AND a.import_id = t.id AND a.source_path = ?))`)
    .get(plan.missionId, plan.id, plan.revision, plan.source, plan.source)
  if (!row?.content_sha256 || (plan.hash && (row.content_sha256 !== plan.hash || row.source_path !== plan.canonical))) {
    throw new Error(changed)
  }
  const taken = db.prepare(`SELECT id FROM gpx_track_imports WHERE mission_id = ? AND source_path = ?
    UNION ALL SELECT import_id FROM gpx_import_aliases WHERE mission_id = ? AND source_path = ?`)
    .get(plan.missionId, plan.target, plan.missionId, plan.target)
  if (taken) throw new Error(occupied)
  return row
}

/** Move only the selected binding. Immutable revision paths, names, colours and outings stay intact. */
function publish(db, plan) {
  checkTrack(db, plan)
  const stamp = new Date().toISOString()
  db.prepare(`UPDATE gpx_import_aliases SET source_path = ?, last_seen_at = ?
    WHERE mission_id = ? AND import_id = ? AND source_path = ?`)
    .run(plan.target, stamp, plan.missionId, plan.id, plan.source)
  if (plan.source === plan.canonical) {
    db.prepare('UPDATE gpx_track_imports SET source_path = ?, updated_at = ? WHERE mission_id = ? AND id = ?')
      .run(plan.target, stamp, plan.missionId, plan.id)
  }
}

/** Main-process engine. A preview is short-lived, belongs to one sender and can be consumed only once. */
function createGpxMoves(db, { ready, record, afterLink }) {
  const pending = new Map()
  const manual = new Map()
  let changes = 0
  let preview
  let running

  /** Read by committed event order, not the laptop clock. */
  function unfinished(missionId) {
    if (!pending.has(missionId)) {
      const last = db.prepare(`SELECT event_type, details_json FROM mission_events WHERE mission_id = ?
        AND event_type IN ('gpx_move_requested','gpx_move_completed','gpx_move_refused','gpx_move_deferred') ORDER BY rowid DESC LIMIT 1`).get(missionId)
      pending.set(missionId, last?.event_type === 'gpx_move_requested' ? JSON.parse(last.details_json) : null)
    }
    return pending.get(missionId)
  }

  /** A superseded or revoked choice cannot turn into a different move. */
  async function perform(request, watches, sender, fileSystem, readSources) {
    const { action, missionId } = request
    if (typeof missionId !== 'string' || !missionId || missionId.length > 200) throw new Error('Invalid GPX mission.')
    const previous = unfinished(missionId)
    if (action === 'defer') {
      if (!previous || previous.token !== request.token) throw new Error('No matching pending GPX move.')
      ready(missionId, previous.id, true)
      const deferred = { ...previous, deferred: true }
      record(missionId, 'gpx_move_deferred', deferred)
      manual.delete(missionId)
      changes++
      pending.set(missionId, null)
      return { token: previous.token, target: previous.target }
    }
    const resume = action === 'resume'
    const saved = preview
    preview = null
    if (!resume && previous) throw new Error('Complete the interrupted GPX move first.')
    if (resume && (!previous || previous.token !== request.token)) throw new Error('No matching pending GPX move.')
    const generation = watches.watchRevision()
    if (action === 'confirm' && (!saved || saved.sender !== sender || saved.generation !== generation ||
      saved.plan.token !== request.token || saved.plan.missionId !== missionId || performance.now() > saved.until)) {
      throw new Error('Preview the GPX move again.')
    }
    const input = action === 'preview' ? request : resume ? previous : saved?.plan
    if (!input || !['preview', 'confirm', 'resume'].includes(action)) throw new Error('Invalid GPX move.')
    const { source, root, folder, id, revision } = input
    if (watches.readingTree()) throw new Error('GPX scan in progress. Try again when it finishes.')
    if (!['darwin', 'linux'].includes(process.platform)) throw new Error(unsupported)
    if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root ||
      typeof source !== 'string' || path.resolve(source) !== source || !source.startsWith(root + path.sep) ||
      !/\.gpx$/iu.test(source) || !allowedName(root, path.basename(source)) ||
      (folder !== '' && !allowedName(root, folder)) || typeof id !== 'string' || !Number.isSafeInteger(revision)) {
      throw new Error('Choose a recorded GPX file and an area in this watched folder.')
    }
    const target = path.join(root, folder, path.basename(source))
    if (source === target || Buffer.byteLength(target) > 4096) throw new Error('Choose another folder with a shorter path.')
    const watch = await watches.loadWatchedGpxFolders(missionId)
    if (watch.warning) throw new Error('Check the warning for the watched folders and save the correct watch before continuing.')
    if (watch.areaRoot !== root) throw new Error('Enable this mission’s subfolders before continuing.')
    fileSystem.assertWatchableGpxDirectory(root)
    if (!resume) {
      // A file can reappear while a stale panel still offers it for moving.
      // Let the normal scan reconcile it before acting on either pathname.
      const status = await readSources(missionId, false, '')
      const record = status.gpxSources?.[id]
      if (status.statusUnavailable || status.heldGpxIds?.includes(id) ||
        !record || record.retired || record.unchecked || record.unverifiable || record.pendingPaths?.length ||
        !record.paths.includes(source) || record.missingPaths.includes(source) ||
        status.unconfirmedGpxFolders?.some(location => location.root === root)) {
        throw new Error('Check the GPX drive and rescan the watched folder before moving this file.')
      }
    }
    // Reuse the private-profile and drive-root checks on the actual directory.
    if (folder) await watches.areaFolder('check', missionId, root, folder)
    else await watches.areaFolder('check', missionId, root, path.relative(root, source).split(path.sep)[0])
    const guard = () => {
      if (watches.watchRevision() !== generation) throw new Error('GPX watch changed. Check the folders and try again.')
      ready(missionId, id)
    }
    guard()
    const parent = path.dirname(source)
    const destination = path.dirname(target)
    const dirs = [...new Set([root, parent, destination])]
    const identities = await Promise.all(dirs.map(directory))
    if (new Set(identities.map(value => value.split(':')[0])).size !== 1) throw new Error(unsupported)
    const row = checkTrack(db, { missionId, id, source, target, revision })
    if (action === 'preview') {
      if (await stat(target)) throw new Error(occupied)
      const file = await stat(source)
      if (!file?.isFile()) throw new Error('GPX source missing or changed. Check the original location and rescan.')
      if (file.nlink !== 1n) throw new Error('This GPX file has other hard links. Keep all copies and check the original before moving.')
      if (!file.ino || file.dev !== (await stat(root))?.dev) throw new Error(unsupported)
      // A drive that cannot flush directory changes cannot support recovery.
      try { await Promise.all([flush(parent), flush(destination)]) }
      catch { throw new Error(unsupported) }
      const plan = { missionId, id, revision, source, target, root, folder, token: randomUUID(), identities,
        fileId: identity(file), hash: row.content_sha256, canonical: row.source_path }
      plan.stamp = (await verifyFile(source, plan, 1)).stamp
      guard()
      preview = { plan, sender, generation, until: performance.now() + 120000 }
      return { token: plan.token, target }
    }
    const plan = input
    if (target !== plan.target || JSON.stringify(identities) !== JSON.stringify(plan.identities) ||
      !/^[a-f0-9-]{36}$/u.test(plan.token)) throw new Error(changed)
    const verifyFolders = async () => {
      const current = await Promise.all(dirs.map(directory))
      if (current.some((value, i) => value !== identities[i])) throw new Error(changed)
      guard()
      checkTrack(db, plan)
    }
    // A crash before recording stageId can leave an empty directory. Never
    // reuse an unverified directory, even if its name matches the move.
    const stageToken = plan.stageId ? plan.stageToken : randomUUID()
    if (!/^[a-f0-9-]{36}$/u.test(stageToken)) throw new Error(changed)
    const stage = path.join(parent, '.sar-gpx-' + stageToken)
    const holding = path.join(stage, 'original')
    const verifyStage = async () => {
      if (!plan.stageId || await directory(stage) !== plan.stageId) throw new Error(changed)
    }
    if (!resume) {
      if (await stat(target)) throw new Error(occupied)
      if ((await verifyFile(source, plan, 1)).stamp !== plan.stamp) throw new Error(changed)
      await verifyFolders()
      record(missionId, 'gpx_move_requested', plan)
      pending.set(missionId, plan)
      changes++
    }
    // Never rename over a destination. A hard link either reserves this exact
    // name exclusively or fails with the original untouched.
    if (!resume || !(await stat(target))) {
      if (resume) await verifyFile(source, plan, 1)
      await verifyFolders()
      try {
        await fs.link(source, target)
      } catch (error) {
        if (!resume) {
          record(missionId, 'gpx_move_refused', { token: plan.token })
          pending.set(missionId, null)
        }
        throw new Error(error.code === 'EEXIST' ? occupied : unsupported)
      }
      await flush(destination)
      await afterLink?.()
    }
    // Capture the source into an exclusive private directory before removing
    // any link. Never unlink the operator's original pathname.
    if (await stat(source)) {
      await verifyIdentity(target, plan, 2)
      await verifyIdentity(source, plan, 2)
      if (!plan.stageId) {
        // Persist the exact holding path before creating anything. An unknown
        // directory from a previous interruption is never reused or deleted.
        const creating = { ...plan, stageToken, holding }
        record(missionId, 'gpx_move_requested', creating)
        pending.set(missionId, creating)
        await fs.mkdir(stage, { mode: 0o700 })
        const staged = { ...creating, stageId: await directory(stage) }
        await flush(parent)
        record(missionId, 'gpx_move_requested', staged)
        pending.set(missionId, staged)
        Object.assign(plan, staged)
      }
      await verifyStage()
      if (await stat(holding)) throw new Error(changed)
      await verifyFolders()
      await verifyStage()
      const { stamp } = await verifyFile(source, plan, 2)
      await verifyIdentity(target, plan, 2, stamp)
      await verifyStage()
      await fs.rename(source, holding)
      await flush(parent)
      await flush(stage)
    }
    if (await stat(stage)) {
      await verifyStage()
      const parked = await stat(holding)
      if (parked?.isFile() && identity(parked) !== plan.fileId) {
        // A sync tool replaced the source in the final window before capture.
        // Restore that file to its visible name exclusively, never over a third file.
        await verifyFolders()
        await verifyStage()
        if (await stat(source)) throw new Error(changed)
        try { await fs.link(holding, source) }
        catch (error) {
          if (error.code === 'EEXIST') throw new Error(changed)
          throw error
        }
        await flush(parent)
        await verifyStage()
        const [visible, retained] = await Promise.all([stat(source), stat(holding)])
        if (visible?.isFile() && retained?.isFile() && identity(visible) === identity(parked) &&
          identity(retained) === identity(parked) && visible.nlink >= 2n && retained.nlink >= 2n) {
          await fs.unlink(holding)
          await flush(stage)
        }
        throw new Error(changed)
      }
      if (parked) {
        const { stamp, bytes } = await verifyFile(holding, plan, 2)
        await verifyFolders()
        await verifyStage()
        await verifyIdentity(target, plan, 2, stamp)
        await verifyIdentity(holding, plan, 2, stamp)
        await fs.unlink(holding)
        try {
          await verifyIdentity(target, plan, 1)
        } catch (error) {
          // A sync tool may have replaced the last other link during unlink.
          // Preserve the verified bytes under the journalled private path.
          await verifyStage()
          const rescue = await fs.open(holding, 'wx', 0o600)
          try { await rescue.writeFile(bytes); await rescue.sync() } finally { await rescue.close() }
          await flush(stage)
          throw error
        }
        await flush(stage)
      }
      await verifyStage()
      await fs.rmdir(stage)
      await flush(parent)
    }
    await verifyFile(target, plan, 1)
    if (await stat(source)) throw new Error(changed)
    await verifyFolders()
    db.transaction(() => {
      guard()
      publish(db, plan)
      record(missionId, 'gpx_move_completed', { token: plan.token, gpx_import_id: id, previous_source_path: source, source_path: target })
    }).immediate()
    pending.set(missionId, null)
    changes++
    return { token: plan.token, target }
  }

  return {
    unfinished,
    generation: () => changes,
    manualRecovery(missionId) {
      if (!manual.has(missionId)) {
        const records = db.prepare(`SELECT details_json FROM mission_events WHERE mission_id = ?
          AND event_type = 'gpx_move_deferred' ORDER BY rowid`).iterate(missionId)
        manual.set(missionId, Array.from(records, row => JSON.parse(row.details_json)))
      }
      return manual.get(missionId)
    },
    busy: () => !!running,
    settled: () => running?.catch(() => undefined) ?? Promise.resolve(),
    run: async (...args) => {
      if (running) throw new Error('Another GPX move is in progress.')
      running = perform(...args)
      try { return await running } finally { running = undefined }
    },
    reservedPaths(missionId) {
      const pendingMove = unfinished(missionId)
      if (!pendingMove) return new Set()
      const reserved = new Set([pendingMove.source, pendingMove.target, pendingMove.canonical])
      const aliases = db.prepare('SELECT source_path FROM gpx_import_aliases WHERE mission_id = ? AND import_id = ?')
      for (const row of aliases.iterate(missionId, pendingMove.id)) reserved.add(row.source_path)
      return reserved
    },
    assertAvailable(missionId, paths, id) {
      const pendingMove = unfinished(missionId)
      if (!pendingMove) return
      const reserved = this.reservedPaths(missionId)
      if (id === pendingMove.id || paths?.some(file => reserved.has(file))) {
        throw new Error('GPX move incomplete. Open Manage area folders and check the pending move.')
      }
    },
    assertEditable(id) {
      if (typeof id !== 'string') return
      const track = db.prepare('SELECT mission_id FROM gpx_track_imports WHERE id = ?').get(id)
      if (track) this.assertAvailable(track.mission_id, null, id)
    },
  }
}

module.exports = { createGpxMoves }
