import type { DataSourceSettings, TrackingAuthMode } from './settings-types'

/**
 * Which tracking server and account a choice was made on, without any
 * secret: Traccar group and device IDs are only meaningful there [DON-402].
 * A bearer token is never stored, so token accounts on one server share a key.
 */
export type TrackingConnectionKey = {
  readonly baseUrl: string
  readonly authMode: TrackingAuthMode
  /** The sign-in name for basic auth, lower-cased; empty for bearer tokens. */
  readonly account: string
}

/** The connection key for saved tracking settings. */
export function trackingConnectionKeyOf(
  dataSource: Pick<DataSourceSettings, 'baseUrl' | 'authMode' | 'email'>,
): TrackingConnectionKey {
  return {
    baseUrl: dataSource.baseUrl.trim().replace(/\/+$/u, ''),
    authMode: dataSource.authMode,
    account: dataSource.authMode === 'basic' ? dataSource.email.trim().toLowerCase() : '',
  }
}

/** True when two keys name the same server and account. */
export function isSameTrackingConnection(a: TrackingConnectionKey, b: TrackingConnectionKey): boolean {
  return a.baseUrl === b.baseUrl && a.authMode === b.authMode && a.account === b.account
}
