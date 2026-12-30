import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'

const { reportingLog } = createRequire(import.meta.url)('../../electron/desktop-reporting.cjs')
const env = { SARTRACKER_ERROR_REPORTING: '1', SENTRY_DSN: 'https://0123456789abcdef0123456789abcdef@o4512690405703680.ingest.de.sentry.io/4512690428117072' }
const local = { append: vi.fn(), appendDurable: vi.fn(), readRecent: vi.fn() }

it('leaves local behaviour intact without explicit consent or in the released app', () => {
  const load = vi.fn()
  for (const settings of [{}, { ...env, SARTRACKER_ERROR_REPORTING: '' }, { ...env, SENTRY_DSN: 'https://unknown.example' }]) {
    expect(reportingLog(local, settings, false, '1.0', load)).toBe(local)
  }
  expect(reportingLog(local, env, true, '1.0', load)).toBe(local)
  expect(load).not.toHaveBeenCalled()
})

it('only reports known codes and excludes arbitrary diagnostic content', () => {
  const init = vi.fn()
  const captureMessage = vi.fn()
  const log = reportingLog(local, env, false, '1.0', () => ({ init, captureMessage }))
  const options = init.mock.calls[0][0]
  expect(options.defaultIntegrations).toBe(false)
  const fields = { path: '/private/secret', password: 'secret', location: 'secret' }
  const input = { level: 'error', event: 'renderer_tracking_cache_write_failed', fields }
  log.append(input)
  log.appendDurable(input)
  log.append({ ...input, event: 'secret' })
  expect(local.appendDurable).toHaveBeenCalledWith(input)
  expect(captureMessage).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(captureMessage.mock.calls)).not.toContain('secret')
  expect(options.beforeSend({message:'secret'})).toBeNull()
  const event = options.beforeSend({ message: captureMessage.mock.calls[0][0], extra: fields, user: fields, breadcrumbs: [fields], contexts: fields })
  expect(event.message).toContain('tracking_cache_write_failed')
  expect(JSON.stringify(event)).not.toContain('secret')
})

it('preserves local write results when the remote integration fails', () => {
  const fail = () => { throw new Error('test failure') }
  expect(reportingLog(local, env, false, '1.0', fail)).toBe(local)
  const result = Promise.resolve()
  const log = reportingLog({ ...local, append: () => result }, env, false, '1.0', () => ({init: vi.fn(), captureMessage: fail}))
  expect(log.append({ level:'error', event:'render_process_gone' })).toBe(result)
})
