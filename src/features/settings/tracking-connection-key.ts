import type { DataSourceSettings, TrackingAuthMode } from './settings-types'

/**
 * Which tracking server and account a choice was made on, without any
 * secret: Traccar group and device IDs are only meaningful there [DON-402].
 * Basic accounts are told apart by sign-in name; bearer accounts by a salted
 * one-way fingerprint of the token, computed in the settings store.
 */
export type TrackingConnectionKey = {
  readonly baseUrl: string
  readonly authMode: TrackingAuthMode
  /** The sign-in name for basic auth, lower-cased; the token fingerprint for bearer, or empty when unknown. */
  readonly account: string
}

/** The connection key for saved tracking settings. */
export function trackingConnectionKeyOf(
  dataSource: Pick<DataSourceSettings, 'baseUrl' | 'authMode' | 'email' | 'accountFingerprint'>,
): TrackingConnectionKey {
  return {
    baseUrl: dataSource.baseUrl.trim().replace(/\/+$/u, ''),
    authMode: dataSource.authMode,
    account: dataSource.authMode === 'basic'
      ? dataSource.email.trim().toLowerCase()
      : dataSource.accountFingerprint ?? '',
  }
}

/**
 * True when two keys name the same server and account. A bearer account
 * without a token fingerprint cannot be identified, so it is never the same
 * as anything [DON-402].
 */
export function isSameTrackingConnection(a: TrackingConnectionKey, b: TrackingConnectionKey): boolean {
  if (a.authMode === 'bearer' && a.account === '') return false
  return a.baseUrl === b.baseUrl && a.authMode === b.authMode && a.account === b.account
}
