'use strict'

const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')
const { syncDirectoryDurably, removeFileDurably, writeFileDurably } = require('./durable-file.cjs')
const { inspectOfficialMapPackageInWorker } = require('./official-map-package-inspector.cjs')
const { runGeoTiff } = require('./discovery-tiff-worker.cjs')
const { isPackageIdentityCurrent, readPackageIdentity } = require('./official-map-package.cjs')

// Keep the same live-store headroom as the archive attachment viewer.
const RESERVE = 1024 ** 3
const NAME = /^sar-import-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.mbtiles$/u
const CHANGED = 'Official map package changed. Choose the original file and try again.'
const CANCELLED = 'Official map package import cancelled. Saved maps unchanged.'

/** Match both current imports and the original fixed-name managed slot. */
function isManagedPackagePath(directory, entry) {
  const name = path.basename(entry.packagePath)
  return path.dirname(entry.packagePath) === directory && (NAME.test(name) || name === entry.mapId + '.mbtiles')
}

/** Refuse unknown capacity and leave the active package in place throughout. */
async function checkSpace(directory, remaining, statfs = fs.statfs) {
  const stats = await statfs(directory).catch(() => null)
  if (!Number.isSafeInteger(stats?.bavail) || !Number.isSafeInteger(stats?.bsize) || stats.bsize <= 0) {
    throw new Error('Official map package free space could not be checked. Check the laptop disk.')
  }
  if (stats.bavail * stats.bsize < remaining + RESERVE) {
    throw new Error('Not enough free disk space to import the official map package. Leave another 1 GiB free for tracking.')
  }
}

/** Check the removable source asynchronously. Never silently omit a live journal. */
async function snapshot(sourcePath) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const sidecar = await fs.lstat(sourcePath + suffix).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (sidecar) throw new Error('Official map package has a SQLite journal sidecar. Ask for a finished package.')
  }
  const stat = await fs.lstat(sourcePath, { bigint: true })
  if (!stat.isFile() || !Number.isSafeInteger(Number(stat.size))) {
    throw new Error('Official map package must be a regular file.')
  }
  return { size: Number(stat.size), identity: identity(stat) }
}

/** Match both the opened handle and the path, including changes in place. */
function identity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')
}

/** Copy a bounded amount per turn and flush before the worker opens the candidate. */
async function copyPackage(sourcePath, destination, initial, signal, progress, statfs, directory) {
  const source = await fs.open(sourcePath, 'r')
  const hash = createHash('sha256')
  try {
    if (identity(await source.stat({ bigint: true })) !== initial.identity) throw new Error(CHANGED)
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let completed = 0
    let nextCheck = 64 * 1024 * 1024
    progress('copy', 0)
    while (completed < initial.size) {
      signal.throwIfAborted()
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, initial.size - completed))
      if (!bytesRead) throw new Error(CHANGED)
      signal.throwIfAborted()
      const chunk = buffer.subarray(0, bytesRead)
      hash.update(chunk)
      await destination.writeFile(chunk)
      completed += bytesRead
      progress('copy', completed)
      if (completed >= nextCheck) {
        await checkSpace(directory, initial.size - completed, statfs)
        nextCheck = completed + 64 * 1024 * 1024
      }
    }
    signal.throwIfAborted()
    if ((await snapshot(sourcePath)).identity !== initial.identity) throw new Error(CHANGED)
    await destination.sync()
    return hash.digest('hex')
  } finally {
    await source.close()
  }
}

/** One installer per single-instance desktop profile. Only Save can publish a candidate. */
function createMapInstaller({ userDataPath, decodeTile, now, withSavedMaps, statfs, getActiveMission }) {
  const directory = path.resolve(userDataPath, 'official-map-packages')
  let active = null
  let pending = null
  let selection = null
  let converting = false
  let converted = null

  /** Setup must yield to a callout even if a removable drive is slow. */
  function interruptGeoTiff() {
    selection = null
    if (converting) active?.abort()
  }

  async function requireIdle() {
    if (await getActiveMission?.()) throw new Error('Discovery: Prepare and save maps outside an active mission.')
  }

  /** Keep the filesystem identity and the saved package in the main process only. */
  async function preview(sourcePath) {
    if (active || pending) throw new Error('Discovery: Finish the current map import first.')
    active = new AbortController()
    converting = true
    selection = null
    const { signal } = active
    try {
      await requireIdle()
      const { identity, bounds, outline, estimate, artwork, sampled, uncertain, free } =
        await runGeoTiff({ sourcePath, directory: userDataPath }, signal)
      const previous = await withSavedMaps(packages => packages.find(entry =>
        replaces({ mapId: 'official_discovery_topo' }, entry)))
      signal.throwIfAborted()
      const ticket = randomUUID()
      selection = { sourcePath, identity, ticket, previous }
      return { bounds, outline, estimate, artwork, sampled, uncertain, free, ticket,
        replacing: Boolean(previous), currentBounds: previous?.bounds ?? null }
    } catch (error) {
      if (signal.aborted) throw new Error(CANCELLED)
      if (error.message?.startsWith('Discovery:') || error.message?.startsWith('Official map package ')) throw error
      throw new Error('Discovery: Could not preview the map. Check the drive and file.')
    } finally {
      converting = false
      active = null
    }
  }

  /** Only touch our own staged names in the real application directory. */
  async function library() {
    const stat = await fs.lstat(directory).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (stat && !stat.isDirectory()) throw new Error('Official map package storage is unavailable.')
    return Boolean(stat)
  }

  /** Resolve interruption on either side of the atomic settings rename. */
  function recover() {
    return withSavedMaps(async (packages) => {
      if (!await library()) return
      const saved = new Set(packages.map((entry) => path.resolve(entry.packagePath)))
      for (const name of await fs.readdir(directory)) {
        if (!name.endsWith('.pending') || !NAME.test(name.slice(0, -8))) continue
        const marker = path.join(directory, name)
        const candidate = marker.slice(0, -8)
        if (!saved.has(candidate)) {
          await removeFileDurably(candidate)
        } else {
          // Settings reached disk first. Only clean up a retired file if
          // neither its identity nor the verified replacement has changed.
          const current = packages.find((entry) => entry.packagePath === candidate)
          if (!current || !isPackageIdentityCurrent(candidate, current.attestation)) continue
          const markerStat = await fs.lstat(marker)
          if (!markerStat.isFile() || markerStat.size > 4096) continue
          const previous = JSON.parse(await fs.readFile(marker, 'utf8'))
          for (const { name, identity } of previous) {
            if (typeof name !== 'string' || (!NAME.test(name) && name !== current.mapId + '.mbtiles')) continue
            const file = path.join(directory, name)
            if (saved.has(file)) continue
            let unchanged = false
            try { unchanged = readPackageIdentity(file) === identity } catch { /* Missing or uncertain. */ }
            if (unchanged) await removeFileDurably(file)
          }
        }
        await removeFileDurably(marker)
      }
      pending = null
    })
  }

  /** A delayed cancel must never delete an already checked copy. */
  async function cancel() {
    active?.abort()
  }

  /** The owning window is leaving. Never wait here for a blocked device read. */
  async function abandon() {
    if (active) active.abort()
    else if (pending) await discard(pending.packagePath)
  }

  /** Only discard the named unsaved copy. A late reply cannot touch another import. */
  async function discard(packagePath) {
    if (!active && pending && pending.packagePath === packagePath) {
      try { await recover() } catch {
        throw new Error('Official map package cleanup failed. Restart to clear the unfinished copy.')
      }
    }
  }

  /** Reuse only main-process evidence and only while the same bytes remain selected. */
  function candidateFor(packages, previous) {
    let candidate = null
    for (const [mapId, file] of packages) {
      if (path.dirname(path.resolve(file)) !== directory || !NAME.test(path.basename(file))) continue
      if (previous.some((entry) => entry.packagePath === file && entry.mapId === mapId)) continue
      if (pending?.packagePath !== file || pending.mapId !== mapId) throw new Error(CHANGED)
      candidate = pending
    }
    return candidate
  }

  /** Replace the managed slot only. Retain independent registrations. */
  function replaces(candidate, entry) {
    if (!candidate || candidate.mapId !== entry?.mapId || typeof entry.packagePath !== 'string') return false
    return entry.packagePath !== candidate.packagePath && isManagedPackagePath(directory, entry)
  }

  /** The durable settings reference now owns this copy. */
  async function published(candidate) {
    if (!candidate) return
    pending = null
    await removeFileDurably(candidate.packagePath + '.pending')
  }

  /** Write only names and identities from the last saved managed slot, never renderer input. */
  async function prepare(candidate, previous) {
    if (!candidate) return
    await checkCandidate(candidate)
    const retired = previous
      .filter((entry) => replaces(candidate, entry) && isPackageIdentityCurrent(entry.packagePath, entry.attestation))
      .map((entry) => ({ name: path.basename(entry.packagePath), identity: entry.attestation.identity }))
    await writeFileDurably(candidate.packagePath + '.pending', JSON.stringify(retired))
  }

  /** Check again just before settings publication, after any slow unrelated work. */
  async function checkCandidate(candidate) {
    if (!candidate) return
    if (candidate === converted) await requireIdle()
    await checkSpace(directory, 0, statfs)
    if (pending !== candidate || !isPackageIdentityCurrent(candidate.packagePath, candidate.attestation)) {
      throw new Error(CHANGED)
    }
  }

  /** Separate copy, full validation and hash comparison, without mutating the live map. */
  async function stage(sourcePath, mapId, report, ticket) {
    if (active) throw new Error('Official map package import already running.')
    const tiff = /\.tiff?$/iu.test(sourcePath)
    const selected = selection
    selection = null
    if (tiff && (!selected || selected.sourcePath !== sourcePath || selected.ticket !== ticket)) {
      throw new Error('Preview this Discovery map again before preparing it.')
    }
    converting = tiff
    active = new AbortController()
    const { signal } = active
    const packagePath = path.join(directory, 'sar-import-' + randomUUID() + '.mbtiles')
    const marker = packagePath + '.pending'
    let ownsFile = false
    let ownsMarker = false
    try {
      await recover()
      if (tiff) await requireIdle()
      const initial = tiff ? { size: 0 } : await snapshot(sourcePath)
      await fs.mkdir(directory, { recursive: true })
      await library()
      await checkSpace(directory, initial.size, statfs)
      signal.throwIfAborted()
      let lastPhase
      let lastReport = 0
      const progress = (phase, completed) => {
        const time = performance.now()
        const total = phase === 'copy' || phase === 'hash' ? initial.size : null
        if (phase === lastPhase && completed !== total && time - lastReport < 200) return
        lastReport = time
        lastPhase = phase
        report?.({ phase, completed, total })
      }
      await fs.writeFile(marker, '[]', { flag: 'wx', mode: 0o600 })
      ownsMarker = true
      await syncDirectoryDurably(directory)
      await syncDirectoryDurably(userDataPath)
      const destination = await fs.open(packagePath, 'wx', 0o600)
      ownsFile = true
      let digest, comparison
      if (tiff) {
        await destination.close()
        comparison = await runGeoTiff({ sourcePath, packagePath, identity: selected.identity,
          previous: selected.previous }, signal, report)
        initial.size = comparison.size
      } else {
        digest = await copyPackage(sourcePath, destination, initial, signal, progress, statfs, directory)
          .finally(() => destination.close())
      }
      await syncDirectoryDurably(directory)
      signal.throwIfAborted()
      progress('integrity', 0)
      const metadata = await inspectOfficialMapPackageInWorker(packagePath, {
        decodeTile, now, signal, sizeBytes: initial.size, onProgress: progress,
      })
      if (metadata.sizeBytes !== initial.size || (!tiff && metadata.attestation.sha256 !== digest)) throw new Error(CHANGED)
      if (tiff) await requireIdle()
      await checkSpace(directory, 0, statfs)
      signal.throwIfAborted()
      pending = { mapId, packagePath, status: 'ready', ...metadata }
      converted = tiff ? pending : null
      const { bounds, minZoom, maxZoom, tileCount, tileFormat, createdAt, verifiedAt } = metadata
      return { packagePath, sizeBytes: initial.size, replacedExisting: false,
        details: { bounds, minZoom, maxZoom, tileCount, tileFormat, createdAt, verifiedAt },
        message: tiff ? describeComparison(selected.previous, comparison)
          : 'File checked. Saving replaces the installed Discovery package.' }
    } catch (error) {
      if (ownsMarker) {
        try {
          if (ownsFile) await removeFileDurably(packagePath)
          await removeFileDurably(marker)
        } catch {
          throw new Error('Official map package was not installed. Restart to clear the unfinished copy.')
        }
      }
      if (signal.aborted) throw new Error(CANCELLED)
      if (error.message?.startsWith('Official map package ') || error.message?.startsWith('Not enough free disk space') ||
        error.message?.startsWith('Discovery:')) throw error
      throw new Error('Official map package could not be copied. Check the source drive and laptop disk space, then try again.')
    } finally {
      converting = false
      active = null
    }
  }
  return { preview, interruptGeoTiff, stage, cancel, discard, abandon, recover, candidateFor, checkCandidate, replaces, published, prepare }
}

/** Counts are intentionally about occupied tiles, never a claim of continuous imagery. */
function describeComparison(previous, { total, complete, lost }) {
  const detail = 'Discovery prepared. ' + (total > complete
    ? (total - complete).toLocaleString() + ' of ' + total.toLocaleString() +
      ' detail tiles are blank, partial or uncertain, including edges.'
    : 'No obvious gaps found in ' + total.toLocaleString() + ' detail tiles.') +
    ' Smaller gaps can be missed. Check your destination by eye.'
  if (!previous) return detail
  const warning = lost === null ? 'The old area could not be compared.' :
    lost === 0 ? 'No obvious loss found. Check edges and gaps by eye.' :
    lost.toLocaleString() + ' old tiles may lose detail or coverage.'
  return 'Saving replaces your current map. ' + warning + ' ' + detail
}

module.exports = { createMapInstaller, isManagedPackagePath }
