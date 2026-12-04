import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../', import.meta.url))
const modules = path.join(repo, 'node_modules')

/** Create a disposable checkout fixture that runs the real Playwright config. */
async function checkout(root, name, config = 'playwright.config.ts') {
  const cwd = path.join(root, name)
  await mkdir(path.join(cwd, 'public'), { recursive: true })
  await symlink(modules, path.join(cwd, 'node_modules'), 'junction')
  await Promise.all([
    writeFile(path.join(cwd, 'package.json'), JSON.stringify({
      private: true, type: 'module', scripts: { predev: 'node gate.mjs', dev: 'vite --configLoader runner' },
    })),
    writeFile(path.join(cwd, 'vite.config.mjs'), `
      export default {
        cacheDir: '.vite-cache',
        optimizeDeps: { noDiscovery: true },
        server: { host: '127.0.0.1', strictPort: true, port: 1420 },
      }
    `),
    writeFile(path.join(cwd, 'index.html'), '<!doctype html><title>Playwright isolation probe</title>'),
    writeFile(path.join(cwd, 'public/checkout.txt'), name),
    writeFile(path.join(cwd, 'probe.config.mjs'), `
      import base from ${JSON.stringify(new URL(`../${config}`, import.meta.url).href)}
      if (base.use.baseURL !== 'http://127.0.0.1:' + process.env.SAR_PLAYWRIGHT_PORT) {
        throw new Error('Configured port did not reach Playwright baseURL')
      }
      if (Array.isArray(base.webServer)) throw new Error('Config must start exactly one server')
      export default {
        testDir: '.',
        use: base.use,
        webServer: { ...base.webServer, timeout: 8000 },
      }
    `),
    writeFile(path.join(cwd, 'probe.spec.mjs'), `
      import { test, expect } from '@playwright/test'
      import { writeFile } from 'node:fs/promises'
      import { existsSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      test('serves this checkout', async ({ request }) => {
        await writeFile('probe-executed', '')
        const peer = process.env.PROBE_PEER
        if (peer) {
          while (!existsSync(peer)) await delay(20)
        }
        const response = await request.get('/checkout.txt')
        expect(await response.text()).toBe(${JSON.stringify(name)})
      })
    `),
    writeFile(path.join(cwd, 'gate.mjs'), `
      import { writeFile } from 'node:fs/promises'
      import { existsSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      if (process.env.PROBE_LATE_COLLISION) {
        await writeFile('child-started', '')
        while (!existsSync('release-child')) await delay(20)
      }
    `),
  ])
  return cwd
}

/** Start an HTTP-only Playwright test with a bounded lifetime. */
function runProbe(cwd, port, { reuse, ...env } = {}) {
  const playwright = path.join(modules, '@playwright/test/cli.js')
  return new Promise(resolve => {
    execFile(process.execPath, [playwright, 'test', '-c', 'probe.config.mjs', '--reporter=line',
      '--workers=1', '--timeout=8000'], {
      cwd, timeout: 15_000, env: { ...process.env, SAR_PLAYWRIGHT_PORT: String(port), SAR_PLAYWRIGHT_REUSE_SERVER: reuse, ...env },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code ?? error.signal ?? 1 : 0, output: stdout + stderr }))
  })
}

/** Provide a foreign listener that also passes Playwright's HTTP readiness check. */
async function listen(port = 0, body = 'foreign') {
  const server = createServer((_, response) => response.end(body))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return server
}

/** Release a listener before handing its port to Playwright. */
function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

/** Keep two port reservations alive until both have been allocated. */
async function availablePorts(count) {
  const reservations = []
  try {
    for (let index = 0; index < count; index++) reservations.push(await listen())
    return reservations.map(server => server.address().port)
  } finally {
    await Promise.all(reservations.map(close))
  }
}

/** Check the exit and ensure a collision never reached any test body. */
function assertCollision(cwd, port, result) {
  assert.equal(result.code, 1, result.output)
  assert.match(result.output, new RegExp(`Port ${port} is already in use`))
  assert.equal(existsSync(path.join(cwd, 'probe-executed')), false, result.output)
}

test('Playwright serves each checkout separately and rejects foreign listeners by default', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sar-playwright-isolation-'))
  t.after(() => rm(root, { force: true, recursive: true }))

  await t.test('overlapping checkouts each read their own marker', async () => {
    const [left, right] = await Promise.all([checkout(root, 'left'), checkout(root, 'right')])
    const [leftPort, rightPort] = await availablePorts(2)
    const results = await Promise.all([
      runProbe(left, leftPort, { PROBE_PEER: path.join(right, 'probe-executed') }),
      runProbe(right, rightPort, { PROBE_PEER: path.join(left, 'probe-executed') }),
    ])
    for (const result of results) assert.equal(result.code, 0, result.output)
  })

  await t.test('an occupied port fails before tests, and explicit reuse still works', async () => {
    const cwd = await checkout(root, 'existing')
    const server = await listen(0, 'existing')
    const port = server.address().port
    try {
      assertCollision(cwd, port, await runProbe(cwd, port))
      const reused = await runProbe(cwd, port, { reuse: '1' })
      assert.equal(reused.code, 0, reused.output)
      assert.equal(await (await fetch(`http://127.0.0.1:${port}/checkout.txt`)).text(), 'existing')
    } finally {
      await close(server)
    }
  })

  await t.test('specialised suites start one server and retain exclusive ownership', async () => {
    const server = await listen()
    const port = server.address().port
    try {
      for (const suite of ['train-c', 'war06', 'war11']) {
        const cwd = await checkout(root, suite, `playwright.${suite}.config.ts`)
        assertCollision(cwd, port, await runProbe(cwd, port, { reuse: '1' }))
      }
    } finally {
      await close(server)
    }
  })

  await t.test('a foreign listener arriving during startup cannot mark the child ready', async () => {
    const cwd = await checkout(root, 'late')
    const [port] = await availablePorts(1)
    const run = runProbe(cwd, port, { PROBE_LATE_COLLISION: '1' })
    let foreign
    try {
      const childStarted = path.join(cwd, 'child-started')
      const deadline = Date.now() + 5000
      while (!existsSync(childStarted) && Date.now() < deadline) await delay(20)
      if (!existsSync(childStarted)) assert.fail((await run).output)
      foreign = await listen(port, 'late')
      let requests = 0
      foreign.on('request', () => { requests++ })
      // The child is still blocked before Vite starts, so any HTTP probe here
      // could only be asking the foreign listener whether the child is ready.
      await delay(1200)
      assert.equal(requests, 0, 'Playwright probed the foreign listener during startup')
      assert.equal(existsSync(path.join(cwd, 'probe-executed')), false)
      await writeFile(path.join(cwd, 'release-child'), '')
      assertCollision(cwd, port, await run)
    } finally {
      await writeFile(path.join(cwd, 'release-child'), '')
      await run
      if (foreign) await close(foreign)
    }
  })
})
