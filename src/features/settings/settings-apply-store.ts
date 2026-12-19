import { create } from 'zustand'
import { trackingServerKey } from '../../../shared/tracking-server.mjs'

export const SETTINGS_RETRY_MESSAGE =
  'Choose Settings → Save & Close to retry, or restart SAR Tracker.'

export const SERVER_MISMATCH_MESSAGE =
  'Tracking is still using a different server. Start is blocked. ' + SETTINGS_RETRY_MESSAGE

type SettingsApplyStoreState = {
  /** Why saved settings could not be applied to the running app, if they could not. */
  readonly failure: string | null
  readonly reportFailure: (message: string) => void
  readonly clearFailure: () => void
  readonly savedServer: string | null | undefined
  readonly appliedServer: string | null
  readonly recordSavedServer: (baseUrl: string) => void
  readonly recordAppliedServer: (baseUrl: string | undefined) => void
}

/** Dismissing an alert or superseding a reload does not change the running transport. */
export function hasTrackingServerMismatch(state: SettingsApplyStoreState): boolean {
  return state.appliedServer !== null && state.savedServer !== undefined && state.appliedServer !== state.savedServer
}

/**
 * Holds the one operator-facing failure from applying saved settings. Settings
 * closes before the running app reloads them, so the failure must outlive the
 * dialog and stay on screen until dismissed or a later apply succeeds
 * [DON-352, audit M-67].
 */
export const useSettingsApplyStore = create<SettingsApplyStoreState>((set) => ({
  failure: null,
  reportFailure: (message) => set({ failure: message }),
  clearFailure: () => set({ failure: null }),
  savedServer: undefined,
  appliedServer: null,
  recordSavedServer: (baseUrl) => set({ savedServer: trackingServerKey(baseUrl) }),
  recordAppliedServer: (baseUrl) => set({ appliedServer: trackingServerKey(baseUrl ?? '') }),
}))
