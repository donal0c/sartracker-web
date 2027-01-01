'use strict'

/**
 * IPC for watched GPX folders saved per mission [DON-337].
 *
 * The main process owns the saved list. Loading a mission's list re-allows
 * those folders for listing, because the operator chose them before the
 * restart. Saving accepts only folders the operator chose in this session (or
 * restored from the saved list), so the renderer cannot widen file access.
 */

const LOAD_WATCHED_GPX_FOLDERS_CHANNEL = 'sartracker:load-watched-gpx-folders'
const SAVE_WATCHED_GPX_FOLDERS_CHANNEL = 'sartracker:save-watched-gpx-folders'

/**
 * Registers the load and save handlers. Each failure is logged as a structured
 * warning (folder count and reason, never folder paths) before it reaches the
 * renderer, which shows it to the operator.
 * @param {{
 *   ipcMain: { handle: (channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => void },
 *   validateIpcSender: (event: unknown) => void,
 *   watchedFolderStore: { areaFolder: (action: string, mission: unknown, root: unknown, name: unknown) => Promise<unknown>, loadWatchedGpxFolders: (missionId: unknown) => Promise<{ paths: string[], warning?: string }>, saveWatchedGpxFolders: (input: unknown) => Promise<{ paths: string[], warning?: string }> },
 *   fileSystem: { assertWatchableGpxDirectory: (path: string) => void, restoreWatchedGpxDirectory: (path: string) => void },
 *   logEvent: (entry: { level: 'warn', event: string, fields: Record<string, unknown> }) => Promise<unknown> | unknown,
 * }} options
 */
function registerGpxWatchedFolderHandlers(options) {
  const { ipcMain, validateIpcSender, watchedFolderStore, fileSystem, logEvent } = options
  if (options.missionStore) {
    const read = require('./gpx-source-presence.cjs').createGpxSourceReader(options)
    ipcMain.handle('sartracker:gpx-move', async (event, input) => {
      validateIpcSender(event)
      try {
        return await options.missionStore.gpxMoves.run(input, watchedFolderStore, event.sender, fileSystem, read)
      } catch (error) {
        await warn('gpx_move_failed', { code: error?.code ?? 'REFUSED' })
        if (error?.code) throw new Error('GPX move could not be verified. Check both folders and drive permissions before trying again.')
        throw error
      }
    })
    ipcMain.handle('sartracker:gpx-sources', async (event, mission, complete, version, scope, confirm) => {
      validateIpcSender(event)
      try {
        return await read(mission, complete, version, scope, confirm)
      } catch (error) {
        await warn('gpx_source_presence_failed', { code: error?.code ?? 'REFUSED' })
        if (typeof mission === 'string' && mission.length > 0 && mission.length <= 200) {
          const reason = error?.code && error.code !== 'NEWER' ? 'Check drive and profile access.' : describeError(error)
          const status = require('./gpx-source-presence.cjs').failedMoveStatus(options.missionStore, mission, reason)
          if (status) return status
        }
        if (error?.code === 'NEWER') throw error
        if (error?.code) throw new Error('GPX source check unavailable. Check the drive and profile, then rescan.')
        throw error
      }
    })
  }

  for (const action of ['list', 'check', 'create', 'preview', 'scan']) {
    ipcMain.handle('sartracker:gpx-area-' + action, async (event, missionId, root, name) => {
      validateIpcSender(event)
      try {
        fileSystem.assertWatchableGpxDirectory(root)
        if ((action === 'scan' || action === 'preview') && options.missionStore?.gpxMoves?.busy()) {
          throw new Error('GPX move in progress. Rescan when it finishes.')
        }
        return await watchedFolderStore.areaFolder(action, missionId, root, name)
      } catch (error) {
        await warn('gpx_area_folder_failed', { action, code: /^[A-Z0-9_]{1,30}$/.test(error?.code ?? '') ? error.code : 'REFUSED' })
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          throw new Error('The GPX folder is unavailable. Reconnect the drive or check the location, then refresh the folders.')
        }
        if (error?.code) {
          throw new Error('The GPX folder operation could not be confirmed. Check disk space, folder permissions and the drive, then refresh.')
        }
        throw error
      }
    })
  }

  /**
   * Logs without letting a logging failure hide the original error.
   * @param {string} event
   * @param {Record<string, unknown>} fields
   */
  async function warn(event, fields) {
    try {
      await logEvent({ level: 'warn', event, fields })
    } catch {
      // The operator still sees the original error in the renderer.
    }
  }

  ipcMain.handle(LOAD_WATCHED_GPX_FOLDERS_CHANNEL, async (event, missionId) => {
    validateIpcSender(event)
    let saved = { paths: [] }
    try {
      saved = await watchedFolderStore.loadWatchedGpxFolders(missionId)
      for (const directoryPath of saved.paths) fileSystem.restoreWatchedGpxDirectory(directoryPath)
    } catch (error) {
      await warn('gpx_watched_folders_load_failed', { reason: redactPaths(describeError(error), saved.paths) })
      throw error
    }
    if (saved.warning !== undefined) {
      await warn('gpx_watched_folders_restored_from_backup', { folderCount: saved.paths.length })
    }
    return saved
  })
  ipcMain.handle(SAVE_WATCHED_GPX_FOLDERS_CHANNEL, async (event, input) => {
    validateIpcSender(event)
    const paths = typeof input === 'object' && input !== null && Array.isArray(input.paths) ? input.paths : null
    try {
      if (paths !== null) {
        for (const directoryPath of paths) fileSystem.assertWatchableGpxDirectory(directoryPath)
      }
      const result = await watchedFolderStore.saveWatchedGpxFolders(input)
      if (result.warning !== undefined) {
        await warn('gpx_watched_folders_backup_failed', { folderCount: result.paths.length, reason: redactPaths(result.warning, result.paths) })
        // The operator is told too: the list saved, its backup needs attention.
        return { paths: result.paths, warning: result.warning }
      }
      return { paths: result.paths }
    } catch (error) {
      await warn('gpx_watched_folders_save_failed', {
        folderCount: paths === null ? null : paths.length,
        reason: redactPaths(describeError(error), paths ?? []),
      })
      throw error
    }
  })
}

/**
 * Replaces folder paths in a message, so logs never carry machine paths.
 * @param {string} message
 * @param {readonly unknown[]} paths
 */
function redactPaths(message, paths) {
  let redacted = message
  for (const entry of paths) {
    if (typeof entry === 'string' && entry.length > 0) redacted = redacted.split(entry).join('<folder>')
  }
  return redacted
}

/** @param {unknown} error */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

module.exports = {
  LOAD_WATCHED_GPX_FOLDERS_CHANNEL,
  SAVE_WATCHED_GPX_FOLDERS_CHANNEL,
  registerGpxWatchedFolderHandlers,
}
