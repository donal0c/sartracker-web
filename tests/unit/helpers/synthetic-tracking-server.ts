const STEP_MS = 20 * 60_000

/** One position ordinary tracking would keep. */
export const fix = (deviceId: string, at: string) => ({ id: 1, deviceId: Number(deviceId), fixTime: at, latitude: 52, longitude: -9.5 })

/**
 * What a working server says to one request. Each tracker has a position every
 * 20 minutes from `start`, so that two questions about the same time agree.
 */
export function goodReply(url: string, roster: unknown, start: string): string {
  const { pathname, searchParams } = new URL(url)
  const deviceId = searchParams.get('deviceId')
  if (pathname.endsWith('/session')) return '{"id":1}'
  if (pathname.endsWith('/groups')) return '[{"id":3,"name":"Base"}]'
  if (pathname.endsWith('/devices')) return JSON.stringify(roster)
  if (deviceId === null) return JSON.stringify([fix('6', start)])
  const origin = Date.parse(start)
  const from = Date.parse(searchParams.get('from') ?? start)
  const to = Date.parse(searchParams.get('to') ?? '')
  const rows = []
  for (let at = origin + Math.ceil((from - origin) / STEP_MS) * STEP_MS; at <= (Number.isNaN(to) ? from : to); at += STEP_MS) rows.push(fix(deviceId, new Date(at).toISOString()))
  return JSON.stringify(rows)
}
