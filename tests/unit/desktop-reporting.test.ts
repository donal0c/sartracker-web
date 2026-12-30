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
afterEach(() => rmSync(dir, { recursive: true, force: true }))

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
