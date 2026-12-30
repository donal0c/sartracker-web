const { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeSync } = require('node:fs')

/**
 * Keeps clock problems that are not yet in the mission record, by mission.
 *
 * The saved times prove that the laptop clock moved back only until the clock
 * catches up. This copy is written beside the database before the database
 * write is tried, so a failed save followed by a restart cannot lose the proof.
 * It holds row ids and times, never names or positions.
 *
 * @param filePath where to keep the copy, or null to keep it in memory only
 */
function createUnsavedClockProblems(filePath = null) {
  const kept = readProblems(filePath)
  const problems = kept ?? new Map()
  let unreadable = kept === null

  /** Replaces the file in one step. The copy in memory still blocks Finish if this fails. */
  function write() {
    if (filePath === null) return
    try {
      if (problems.size === 0) {
        rmSync(filePath, { force: true })
        return
      }
      const temporaryPath = `${filePath}.tmp`
      const file = openSync(temporaryPath, 'w', 0o600)
      try {
        writeSync(file, JSON.stringify(Object.fromEntries(problems)))
        fsyncSync(file)
      } finally {
        closeSync(file)
      }
      renameSync(temporaryPath, filePath)
    } catch (error) {
      console.error('The copy of an unsaved laptop clock problem could not be updated. It is kept until SAR Tracker closes.', error)
    }
  }

  return {
    get: (missionId) => problems.get(missionId) ?? null,
    /** Whether a problem was kept but its details are lost. True until a mission has it on record. */
    isUnreadable: () => unreadable,
    remember(missionId, problem) {
      problems.set(missionId, problem)
      write()
    },
    forget(missionId) {
      if (!problems.delete(missionId) && !unreadable) return
      unreadable = false
      write()
    },
  }
}

/** Reads the copies left by an earlier run, or returns null when there is a file that cannot be read. */
function readProblems(filePath) {
  if (filePath === null) return new Map()
  try {
    return new Map(Object.entries(JSON.parse(readFileSync(filePath, 'utf8'))))
  } catch (error) {
    if (error?.code === 'ENOENT') return new Map()
    console.error('The copy of an unsaved laptop clock problem could not be read. The running mission will ask for its times to be checked.', error)
    return null
  }
}

module.exports = { createUnsavedClockProblems }
