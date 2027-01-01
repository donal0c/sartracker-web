export const SERVER_LOCK_MESSAGE: string
export function trackingServerKey(baseUrl: string): string | null
export function changesTrackingServer(previous: string, next: string): boolean
export function includesCredentials(url: URL): boolean
export const LOGIN_DESTINATION_MESSAGE: string
export function reusesLoginElsewhere(savedBaseUrl: string, dataSource: {
  readonly baseUrl: string
  readonly secretInput?: string
  readonly clearSecret?: boolean
}): boolean
