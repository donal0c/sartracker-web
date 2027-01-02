import type { MissionStore } from './tauri-mission-store'
import { createBreadcrumbQueryClient } from './breadcrumb-query-client'
import { withAdminApproval } from '../../features/admin-sign-off/admin-approval'

/**
 * Creates the Electron-backed mission store adapter.
 */
export function createElectronMissionStore(): MissionStore {
  const bridge = window.sartrackerElectron
  if (bridge === undefined) {
    throw new Error('Electron mission store bridge is not available.')
  }
  return withAdminApproval({ ...bridge.missionStore, ...createBreadcrumbQueryClient(bridge.missionStore) })
}
