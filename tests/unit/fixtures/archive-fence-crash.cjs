'use strict'

const Database = require('better-sqlite3')
const { createElectronMissionStore } = require('../../../electron/mission-store.cjs')

// Exit inside the real SQLite transaction, after journal settlement and before
// fence deletion. No close, rollback or simulated restart in the dying process.
const prepare = Database.prototype.prepare
Database.prototype.prepare = function (sql) {
  if (sql.includes('DELETE FROM mission_finalization_fences') && this.inTransaction) {
    const settled = prepare.call(this, `SELECT 1 FROM metadata
      WHERE key GLOB 'archive_custody_operation:*'`).get()
    if (settled) process.exit(73)
  }
  return prepare.call(this, sql)
}

const [, , userDataPath, missionId] = process.argv
const store = createElectronMissionStore({
  userDataPath,
  startMissionArchiveCreateWorker() {
    throw new Error('Injected creation failure before registration')
  },
})
store.finalizeMission(missionId, {
  passphrase: 'Four calm words 2026!',
  recoveryCode: '01234-56789-ABCDE-FGHJK-MNPQR-STVWX-YZ012-34567',
}).catch((error) => {
  console.error(error)
  process.exit(1)
})
