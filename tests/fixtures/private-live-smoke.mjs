// Offline substitute for the live check's app, provider, clock and SQLite reads.
import { registerHooks } from 'node:module'
import { writeFile, stat } from 'node:fs/promises'
import path from 'node:path'

registerHooks({
  resolve(specifier, context, next) {
    if (mode === 'cleanup' && context.parentURL?.endsWith('/lib/private-live.mjs')
      && specifier === 'node:fs/promises') {
      const source = "export { mkdtemp, realpath } from 'node:fs/promises'; export async function rm() { throw Error('Dummy Tail') }"
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) }
    }
    if (context.parentURL?.endsWith('/checks/live-traccar.mjs')
      && /\/(app|store|operator|team-mission)\.mjs$/.test(specifier)) {
      return { shortCircuit: true, url: import.meta.url }
    }
    return next(specifier, context)
  },
})
const mode = process.env.SMOKE_CASE
const timer = globalThis.setTimeout
globalThis.setTimeout = (fn, ms, ...args) =>
  timer(fn, mode === 'timeout' && ms === 30 * 60_000 ? 1200 : ms, ...args)
const fixTime = '2026-01-01T10:00:00Z'
const position = { id: 987654, latitude: 52.123456, longitude: -9, fixTime }
globalThis.fetch = async () => ({ ok: true, json: async () => [position] })
export const delay = async () => {}
export const openMissionSection = async () => {}
export const waitForBackfill = async () => ({ seconds: 1 })
export const withStore = () => [{ id: position.id, lat: mode === 'fail' ? 0 : position.latitude, lon: -9, timestamp: fixTime }]

/** Leave realistic private files and expose the staging location only to the test. */
export async function launchApp(ctx, { profile }) {
  const dummy = 'Dummy Tail 987654 52.123456'
  for (const name of ['mission-store.sqlite', 'mission-store.sqlite-wal', 'tracking-cache.json']) {
    await writeFile(path.join(profile, name), dummy)
  }
  await writeFile(path.join(ctx.runDir, 'live.log'), dummy)
  await writeFile(process.env.PROBE, JSON.stringify([ctx.runDir, (await stat(ctx.runDir)).mode & 0o777]))
  if (mode === 'error') throw new Error(dummy)
  if (mode === 'interrupt' || mode === 'timeout') await new Promise(resolve => timer(resolve, 6000))
  let first = true
  return {
    stop: async () => {},
    shot: async () => { throw new Error('Screenshots forbidden') },
    page: {
      getByTestId: () => new Proxy({}, { get: () => async () => {} }),
      evaluate: async () => {
        if (!first) return fixTime
        first = false
        return { trackingConfig: { baseUrl: 'https://dummy.invalid', token: 'Dummy Tail' } }
      },
    },
  }
}
