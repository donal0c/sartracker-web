import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { createReporting, reportingHandler, mapFailure } = createRequire(import.meta.url)('../../electron/desktop-reporting.cjs')
const { version } = createRequire(import.meta.url)('../../package.json')
let dir: string
const local = { append: vi.fn(() => 'local'), appendDurable: vi.fn(() => 'saved') }
const input = { level: 'error', event: 'renderer_tracking_cache_write_failed', fields: { name: 'secret' } }
const send = vi.fn<(body: string, signal: AbortSignal) => Promise<number>>()
function open() { return createReporting({ dir, local, send, version, packaged: true }) }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reporting-'))
  send.mockReset().mockResolvedValue(200)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

it('retries temporary failures, expires old reports and never forwards arbitrary fields', async () => {
  const file = join(dir, 'error-reporting.json')
  const row = { time: Date.now(), code: input.event, version: '1.2.3', id: 'a'.repeat(32), secret: 'private' }
  writeFileSync(file, JSON.stringify({ enabled: true, queue: [
    { ...row, time: Date.now() - 49 * 3600000 }, { ...row, code: 'private' }, row,
  ] }))
  const app = open()
  await app.flush()
  expect(send).toHaveBeenCalledOnce()
  expect(send.mock.calls[0][0]).not.toContain('private')
  expect(JSON.parse(readFileSync(file, 'utf8')).queue).toEqual([])
  await app.set(false)
})

it('fails closed on unreadable consent and can reset the choice', async () => {
  writeFileSync(join(dir, 'error-reporting.json'), 'invalid')
  const app = open()
  expect(await app.status()).toBeNull()
  app.log.append(input)
  expect(send).not.toHaveBeenCalled()
  expect(await app.set(false)).toBe(false)
})

it('preserves startup errors before consent loads and stops without waiting for the network', async () => {
  const file = join(dir, 'error-reporting.json')
  writeFileSync(file, JSON.stringify({ enabled: true, queue: [] }))
  const app = open()
  app.log.append({ ...input, event: 'startup_failure' })
  app.log.append({ ...input, event: 'uncaught_exception' })
  await app.beforeExit()
  expect(JSON.parse(readFileSync(file, 'utf8')).queue.map((row: { code: string }) => row.code))
    .toEqual(['startup_failure', 'uncaught_exception'])
  expect(send).not.toHaveBeenCalled()
})

it('caps an offline queue and recognises actual GPX failures', async () => {
  const app = open()
  await app.set(true)
  send.mockResolvedValue(503)
  const start = Date.now()
  const clock = vi.spyOn(Date, 'now')
  for (let i = 0; i < 32; i++) {
    clock.mockReturnValue(start + i * 61000)
    app.log.append({ ...input, event: 'gpx_watched_folders_save_failed' })
  }
  await app.flush()
  const saved = JSON.parse(readFileSync(join(dir, 'error-reporting.json'), 'utf8'))
  expect(saved.queue).toHaveLength(30)
  expect(saved.queue[0].time).toBe(start + 122000)
  await app.set(false)
})

it.each([429, 408, 503])('retries %i in session then records a permanent rejection locally', async status => {
  const app = open()
  await app.set(true)
  vi.useFakeTimers()
  send.mockResolvedValueOnce(status).mockResolvedValueOnce(403)
  local.append.mockClear()
  app.log.append(input)
  await app.flush()
  await vi.advanceTimersByTimeAsync(60000)
  await app.flush()
  expect(send).toHaveBeenCalledTimes(2)
  expect(local.append).toHaveBeenCalledWith(expect.objectContaining({ event: 'error_report_rejected' }))
  await app.set(false)
})

it('expires during retry without logging a false rejection', async () => {
  const app = open()
  await app.set(true)
  vi.useFakeTimers()
  send.mockResolvedValueOnce(503)
  local.append.mockClear()
  app.log.append(input)
  await app.flush()
  vi.setSystemTime(Date.now() + 49 * 3600000)
  await vi.advanceTimersByTimeAsync(60000)
  await app.flush()
  expect(send).toHaveBeenCalledOnce()
  expect(local.append).toHaveBeenCalledOnce()
  await app.set(false)
})

it('rejects concurrent confirmation and invalid inputs', async () => {
  const reporting = open()
  const owner = { isDestroyed: () => false }
  const handle = reportingHandler({ reporting, validateIpcSender: vi.fn(),
    dialog: { showMessageBox: async () => ({ response: 0 }) }, BrowserWindow: { fromWebContents: () => owner } })
  await expect(handle({ sender: owner }, 'true')).rejects.toThrow()
  const first = handle({ sender: owner }, true)
  await expect(handle({ sender: owner }, true)).rejects.toThrow()
  expect(await first).toBe(false)
})

it('rejects oversized consent files', async () => {
  writeFileSync(join(dir, 'error-reporting.json'), JSON.stringify({ enabled: true, queue: [], padding: 'x'.repeat(16384) }))
  expect(await open().status()).toBeNull()
})

it('requires consent, preserves local results and strips sensitive fields', async () => {
  const app = open()
  expect(await app.status()).toBe(false)
  expect(app.log.append(input)).toBe('local')
  expect(send).not.toHaveBeenCalled()
  await app.set(true)
  app.log.append({ ...input, event: 'secret' })
  expect(app.log.appendDurable(input)).toBe('saved')
  app.log.append(input)
  await app.flush()
  expect(send).toHaveBeenCalledOnce()
  const body = send.mock.calls[0][0]
  expect(body).toContain(input.event)
  expect(body).toContain(version)
  expect(body).not.toContain('"user"')
  expect(body).not.toContain('{{auto}}')
  expect(body).not.toContain('secret')
  await app.set(false)
})

it.each([
  ['Official map package import cancelled. Saved maps unchanged.', 'info'],
  ['Discovery: Cancelled. Saved maps unchanged.', 'info'],
  ['Discovery: Choose a standard TIFF, not BigTIFF.', 'warn'],
  ['Discovery: Prepare and save maps outside an active mission.', 'warn'],
  ['Discovery: Could not preview the map. Check the drive and file.', 'error'],
])('classifies map outcomes without uploading explanations (%s)', (message, level) => {
  const entry = mapFailure(new Error(message), true)
  expect(entry.level).toBe(level)
  expect(JSON.stringify(entry)).not.toContain(message)
})

it('requires confirmation in the requesting window and refuses consent after it closes', async () => {
  const reporting = open()
  const owner = { isDestroyed: vi.fn().mockReturnValue(false) }
  const dialog = { showMessageBox: vi.fn().mockResolvedValueOnce({ response: 0 }).mockResolvedValue({ response: 1 }) }
  const handle = reportingHandler({ reporting, validateIpcSender: vi.fn(), dialog, BrowserWindow: { fromWebContents: () => owner } })
  expect(await handle({ sender: owner }, true)).toBe(false)
  expect(dialog.showMessageBox).toHaveBeenCalledWith(owner, expect.objectContaining({ defaultId: 0 }))
  const answer = handle({ sender: owner }, true)
  owner.isDestroyed.mockReturnValue(true)
  expect(await answer).toBe(false)
  owner.isDestroyed.mockReturnValue(false)
  expect(await handle({ sender: owner }, true)).toBe(true)
  expect(await handle({ sender: owner }, false)).toBe(false)
})

it('recovers offline reports on restart and clears the queue on withdrawal', async () => {
  send.mockRejectedValueOnce(new Error('offline'))
  const app = open()
  await app.set(true)
  app.log.append(input)
  await app.flush()
  app.stop()
  const saved = join(dir, 'error-reporting.json')
  expect(readFileSync(saved, 'utf8')).not.toContain('secret')
  const restarted = open()
  await restarted.flush()
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[0][0]).toBe(send.mock.calls[1][0])
  await restarted.set(false)
  expect(await open().status()).toBe(false)
})

it('drops tampered queue data and aborts in-flight delivery immediately on withdrawal', async () => {
  writeFileSync(join(dir, 'error-reporting.json'), JSON.stringify({ enabled: true, queue: [{ code: 'secret' }] }))
  const app = open()
  await app.flush()
  expect(send).not.toHaveBeenCalled()
  await app.set(true)
  send.mockImplementationOnce((_, signal) => new Promise(resolve => signal.addEventListener('abort', () => resolve(500))))
  app.log.append(input)
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce())
  await app.set(false)
  expect(send.mock.calls[0][1].aborted).toBe(true)
  await app.flush()
  expect(await open().status()).toBe(false)
})
