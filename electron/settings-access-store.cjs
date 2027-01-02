'use strict'

const { createHash, randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const path = require('node:path')

const { isVerifier } = require('./access-secret.cjs')
const { removeFileDurably, syncDirectoryDurably, writeFileDurably } = require('./durable-file.cjs')

const RECORD_VERSION = 1
// One queue for each set of files, however many stores were opened on it, so
// two of them cannot both decide that the same change is still the newest.
const queues = new Map()

/**
 * Keeps the local settings-protection record in two private copies. Only
 * salted hashes are stored, never a passphrase or recovery code [DON-219].
 */
function createSettingsAccessStore({ userDataPath, now }) {
  return createAccessStore({ userDataPath, now, baseName: 'settings-access', isRecord: isAccessRecord })
}

/**
 * Keeps one record of salted hashes in two private copies and a marker, all
 * named after `baseName`. `isRecord` decides whether a stored record is intact.
 *
 * @param {{ userDataPath: string, baseName: string, isRecord: (record: unknown) => boolean, now?: () => Date }} options
 */
function createAccessStore({ userDataPath, baseName, isRecord, now = () => new Date() }) {
  const copies = [`${baseName}.json`, `${baseName}.backup.json`].map((name) => path.join(userDataPath, name))
  // Written last. It outlives the loss of both copies, so lost protection is
  // never mistaken for protection that was never set up, and it names the newest
  // generation, so an older copy cannot bring back a spent recovery code.
  const enrolled = path.join(userDataPath, `${baseName}.enrolled.json`)

  /** Reads and writes take turns, so a repair can never undo a newer change. */
  function exclusive(task) {
    const key = path.resolve(enrolled)
    const operation = (queues.get(key) ?? Promise.resolve()).then(task)
    const settled = operation.catch(() => undefined).then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    queues.set(key, settled)
    return operation
  }

  /**
   * Decides what the files prove. Anything short of one intact, newest copy is
   * `damaged`; only the complete absence of all three files is `unconfigured`.
   */
  async function inspect() {
    const [first, second, marker] = await Promise.all([...copies, enrolled].map(readSealed))
    if ([first, second, marker].every((entry) => entry.state === 'missing')) return { state: 'unconfigured' }
    const intact = [first, second].filter((entry) => entry.state === 'ok' && isRecord(entry.record))
    intact.sort((a, b) => b.record.generation - a.record.generation)
    const [best, other] = intact
    const conflicting = best !== undefined && other !== undefined && (
      best.record.enrollmentId !== other.record.enrollmentId
      || (best.record.generation === other.record.generation && best.seal !== other.seal))
    const superseded = marker.state === 'ok' && best !== undefined && (
      marker.record?.enrollmentId !== best.record.enrollmentId
      || !(marker.record.generation <= best.record.generation))
    if (best === undefined || conflicting || superseded) return { state: 'damaged' }
    const healthy = intact.length === 2 && best.seal === other.seal
      && marker.state === 'ok' && marker.record.generation === best.record.generation
    return { state: 'configured', record: best.record, healthy, entries: [first, second, marker] }
  }

  /** Reads the record and repairs a missing, older or damaged copy from the newest one. */
  function load() {
    return exclusive(async () => {
      const found = await inspect()
      if (found.state !== 'configured' || found.healthy) return found
      const healthy = await publishCopies(found.record, found.entries)
      return { ...found, healthy }
    })
  }

  /**
   * Publishes a new record if the stored one is still `expectedGeneration`
   * (0 when nothing is set up). The first copy is the commit point: once it is
   * in place the change has happened, and later copies only add redundancy.
   * The old spare copy is retired first, so once the change has happened no
   * file holding the spent passphrase or recovery code is left to come back.
   *
   * `refuse` is asked with the files held, before anything is touched, and
   * `stillWanted` again just before the commit point. Either can stop the
   * change with the stored record as it was.
   *
   * @param {number} expectedGeneration
   * @param {object} record
   * @param {{ refuse?: () => Promise<string | null>, stillWanted?: () => string | null }} [checks]
   * @returns {Promise<{ committed: boolean, healthy: boolean, damaged?: boolean, refusal?: string }>}
   */
  function replace(expectedGeneration, record, { refuse = async () => null, stillWanted = () => null } = {}) {
    return exclusive(async () => {
      const found = await inspect()
      if (found.state === 'damaged') return { committed: false, healthy: false, damaged: true }
      const current = found.state === 'unconfigured' ? 0 : found.record.generation
      if (current !== expectedGeneration) return { committed: false, healthy: false }
      const refusal = await refuse() ?? stillWanted()
      if (refusal !== null) return { committed: false, healthy: false, refusal }
      const contents = seal(record)
      if (found.state === 'configured') {
        // The only remaining copy must be the proven one before the spare goes.
        if (found.entries[0].seal !== sealOf(found.record)) {
          await keepDamaged(copies[0], found.entries[0])
          await writeFileDurably(copies[0], seal(found.record))
        }
        await keepDamaged(copies[1], found.entries[1])
        await removeFileDurably(copies[1])
        const late = stillWanted()
        if (late !== null) {
          await publishCopies(found.record, [{ state: 'ok', seal: sealOf(found.record) }, undefined, found.entries[2]])
          return { committed: false, healthy: false, refusal: late }
        }
      }
      try {
        await writeFileDurably(copies[0], contents)
      } catch (error) {
        // The rename can succeed and only its confirmation fail.
        const written = await readSealed(copies[0])
        if (written.state !== 'ok' || written.seal !== sealOf(record)) throw error
        return { committed: true, healthy: false }
      }
      return { committed: true, healthy: await publishCopies(record, [{ state: 'ok', seal: sealOf(record) }, undefined, found.entries?.[2]]) }
    })
  }

  /**
   * Writes whatever is not already current, each file on its own so one failure
   * does not stop the others. Returns false if any could not be written.
   */
  async function publishCopies(record, entries) {
    const marker = { enrollmentId: record.enrollmentId, generation: record.generation }
    let healthy = true
    // The marker goes first: it is what stops an older copy being believed.
    for (const [index, filePath, value] of [[2, enrolled, marker], [0, copies[0], record], [1, copies[1], record]]) {
      if (entries[index]?.seal === sealOf(value)) continue
      try {
        await keepDamaged(filePath, entries[index])
        await writeFileDurably(filePath, seal(value))
      } catch {
        healthy = false
      }
    }
    return healthy
  }

  /** Never writes over a file that could not be understood: it is kept beside the repair. */
  async function keepDamaged(filePath, entry) {
    if (entry?.state !== 'damaged') return
    const stamp = now().toISOString().replace(/[:.]/gu, '-')
    await fs.rename(filePath, `${filePath}.damaged-${stamp}-${randomUUID().slice(0, 8)}`)
    await syncDirectoryDurably(userDataPath)
  }

  return { load, replace }
}

/** Adds a checksum so a truncated or altered file is noticed rather than trusted. */
function seal(record) {
  return `${JSON.stringify({ version: RECORD_VERSION, seal: sealOf(record), record }, null, 2)}\n`
}

function sealOf(record) {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex')
}

/** Reads one file as missing, unreadable, damaged, or intact. */
async function readSealed(filePath) {
  let text
  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    return { state: error?.code === 'ENOENT' ? 'missing' : 'unreadable' }
  }
  try {
    const parsed = JSON.parse(text)
    if (parsed.version === RECORD_VERSION && parsed.seal === sealOf(parsed.record)) {
      return { state: 'ok', seal: parsed.seal, record: parsed.record }
    }
  } catch {
    // Reported as damaged below.
  }
  return { state: 'damaged' }
}

/** Accepts only the exact stored shape; anything else is damage, not a default. */
function isAccessRecord(record) {
  return typeof record?.enrollmentId === 'string' && record.enrollmentId !== ''
    && Number.isSafeInteger(record.generation) && record.generation >= 1
    && isVerifier(record.passphrase) && isVerifier(record.recovery) && Array.isArray(record.history)
}

module.exports = { createAccessStore, createSettingsAccessStore }
