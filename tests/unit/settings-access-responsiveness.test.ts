import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, inject, it } from 'vitest'

const require = createRequire(import.meta.url)
const { createSettingsAccess } = require('../../electron/settings-access.cjs') as {
  createSettingsAccess(options: { userDataPath: string }): {
    request(sender: object, input: object): Promise<{ code: string; ticket?: string; recoveryCode?: string }>
  }
}

it('keeps the main loop free while passphrases are set up and checked [DON-219]', async () => {
  const userDataPath = await mkdtemp(path.join(tmpdir(), 'sar-settings-access-loop-'))
  const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false })
  const access = createSettingsAccess({ userDataPath })
  const passphrase = 'synthetic passphrase one'
  let worst = 0
  let ticks = 0
  let last = performance.now()
  const timer = setInterval(() => {
    worst = Math.max(worst, performance.now() - last)
    last = performance.now()
    ticks += 1
  }, 5)
  try {
    const begun = await access.request(sender, { action: 'beginSetup', passphrase })
    await access.request(sender, { action: 'confirm', ticket: begun.ticket, recoveryCode: begun.recoveryCode })
    expect(await access.request(sender, { action: 'unlock', passphrase })).toMatchObject({ code: 'done' })
    expect(ticks).toBeGreaterThan(5)
    // The wall-clock limit is asserted by the serial responsiveness suite.
    if (inject('releaseResponsivenessMode') === 'release-qualification') expect(worst).toBeLessThan(200)
  } finally {
    clearInterval(timer)
    await rm(userDataPath, { recursive: true, force: true })
  }
})
