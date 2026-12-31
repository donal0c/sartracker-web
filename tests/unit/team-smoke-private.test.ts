// @vitest-environment node
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect, it } from 'vitest'

it.skipIf(process.platform === 'win32').each([
  ['success', 'PASS'], ['fail', 'FAIL'], ['error', 'NOT TESTED'],
  ['timeout', 'NOT TESTED'], ['interrupt', 'NOT TESTED'],
  ['cleanup', 'NOT TESTED'], ['overlap', 'NOT TESTED'],
])('isolates live smoke files and summaries on %s [DON-458]', async (mode, expected) => {
  const root = await mkdtemp(path.join(tmpdir(), 'private-test-'))
  const out = path.join(root, 'results')
  const probe = path.join(root, 'probe')
  const selector = path.join(root, 'selector')
  try {
    await mkdir(out)
    await writeFile(selector, '987654', { mode: 0o600 })
    for (const name of ['settings.json', 'credentials.json']) await writeFile(path.join(root, name), 'Dummy Tail')
    const child = spawn(process.execPath, [
      '--import', './tests/fixtures/private-live-smoke.mjs', 'scripts/team-smoke/run.mjs',
      '--only', 'live-traccar', '--out', out, '--app', '/dummy/987654', '--app-arg', '--dummy=Dummy Tail',
      '--live-config', root, '--live-selector', selector,
    ], { env: { PATH: process.env.PATH, DISPLAY: ':dummy', TMPDIR: mode === 'overlap' ? out : root,
      SMOKE_CASE: mode, PROBE: probe } })
    let output = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
    const closed = once(child, 'close')
    if (mode === 'interrupt') {
      while (!existsSync(probe) && child.exitCode === null && child.signalCode === null) await delay(10)
      child.kill('SIGINT')
    }
    const [code] = await closed
    expect(code, output).toBe(mode === 'interrupt' ? 130 : mode === 'cleanup' ? 1 : 0)
    if (mode === 'overlap') expect(existsSync(probe)).toBe(false)
    else {
      const [dir, permissions] = JSON.parse(await readFile(probe, 'utf8'))
      expect(dir.startsWith(out)).toBe(false)
      expect(permissions).toBe(0o700)
      expect(existsSync(dir)).toBe(mode === 'cleanup')
    }
    expect((await readdir(out)).sort()).toEqual(['results.json', 'results.md'])
    const json = await readFile(path.join(out, 'results.json'), 'utf8')
    const markdown = await readFile(path.join(out, 'results.md'), 'utf8')
    expect(JSON.parse(json).records[0].result).toBe(expected)
    expect(output + json + markdown).not.toMatch(/Dummy Tail|987654|52\.123456|dummy\.invalid|credentials\.json/)
    if (mode === 'timeout') expect(markdown).toMatch(/timed out/i)
    if (mode === 'interrupt') expect(markdown).toMatch(/interrupted/i)
    if (mode === 'cleanup') expect(markdown).toMatch(/private cleanup incomplete/i)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 12_000)
