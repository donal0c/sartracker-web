import { invoke } from '@tauri-apps/api/core'

import { getBrowserHarnessStore } from '../../features/browser-validation/browser-harness-store'
import { shouldEnableMissionBrowserHarness } from '../../features/mission/mission-browser-harness'
import { isElectronRuntimeAvailable } from '../../lib/desktop-runtime'
import { isTauriRuntimeAvailable } from '../../lib/tauri-runtime'
import { openReviewedElectronMarkerAttachment } from '../marker-attachment-store/electron-marker-attachment-store'

export async function openExternalPath(path: string): Promise<void> {
  const normalizedPath = path.trim()
  if (normalizedPath === '') {
    throw new Error('Path is required.')
  }

  if (isTauriRuntimeAvailable()) {
    await invoke('open_external_path', { path: normalizedPath })
    return
  }

  if (isElectronRuntimeAvailable()) {
    const bridge = window.sartrackerElectron
    if (bridge === undefined) {
      throw new Error('Electron file launcher bridge is not available.')
    }
    await bridge.openExternalPath(normalizedPath)
    return
  }

  if (shouldEnableMissionBrowserHarness()) {
    await getBrowserHarnessStore().openExternalPath(normalizedPath)
    return
  }

  window.open(normalizedPath, '_blank', 'noopener,noreferrer')
}

/**
 * Opens a marker attachment from live Mission Review. The desktop app resolves
 * the saved evidence itself and hands out a disposable copy, so an external
 * editor can never overwrite the original. The result names the viewing folder
 * when it holds leftovers that could not be cleared, and is null when this
 * runtime opened the stored path itself, so no viewing copy may be claimed.
 */
export async function openReviewedMarkerAttachment(input: {
  readonly missionId: string
  readonly markerId: string
  readonly attachmentPath: string
}): Promise<{ readonly retainedFolder: string | null } | null> {
  if (!isTauriRuntimeAvailable() && isElectronRuntimeAvailable()) {
    return openReviewedElectronMarkerAttachment(input)
  }
  await openExternalPath(input.attachmentPath)
  return null
}
