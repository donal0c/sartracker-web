'use strict'

const { validateGpxImportEnvelope } = require('./gpx-import-envelope.cjs')

/** Revalidate the renderer's bounded envelope and file access before worker dispatch. */
function registerGpxEvidenceImportHandler({ ipcMain, channel, validateIpcSender, fileSystem, missionStore }) {
  ipcMain.handle(channel, async (event, input) => {
    validateIpcSender(event)
    const envelope = validateGpxImportEnvelope(input)
    const paths = await fileSystem.validateGpxEvidencePaths(envelope.paths)
    return missionStore.importGpxEvidencePaths({ ...envelope, paths })
  })
}

module.exports = { registerGpxEvidenceImportHandler }
