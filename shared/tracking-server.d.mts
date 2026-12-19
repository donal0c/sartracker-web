export const SERVER_LOCK_MESSAGE: string
export function trackingServerKey(baseUrl: string): string | null
export function changesTrackingServer(previous: string, next: string): boolean
export function includesCredentials(url: URL): boolean
