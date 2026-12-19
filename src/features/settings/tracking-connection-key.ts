import { trackingServerKey } from '../../../shared/tracking-server.mjs'
import type { DataSourceSettings, TrackingAuthMode } from './settings-types'

/**
 * Which tracking server and username login a choice was made on, without any
 * secret: Traccar group and device IDs are only meaningful there [DON-402].
 * Only a username (basic) login can bind the team default; a token (bearer)
 * login never auto-ticks it (Donal, 2 Dec).
 */
export type TrackingConnectionKey = {
  readonly baseUrl: string
  readonly authMode: TrackingAuthMode
  /** The sign-in name for a username login, lower-cased; empty for a token login. */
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

/**
 * True when two keys name the same server URL and the same username login.
 * A token login is never the same as anything, so it never auto-ticks [DON-402].
 */
export function isSameTrackingConnection(a: TrackingConnectionKey, b: TrackingConnectionKey): boolean {
  if (a.authMode !== 'basic' || b.authMode !== 'basic' || a.account !== b.account) return false
  // The browser can list a team without a configured server. Keep exact
  // matches, but never treat two different unusable addresses as the same.
  if (typeof a.baseUrl === 'string' && a.baseUrl === b.baseUrl) return true
  const server = trackingServerKey(a.baseUrl)
  return server !== null && server === trackingServerKey(b.baseUrl)
}
