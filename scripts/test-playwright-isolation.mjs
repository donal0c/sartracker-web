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
import { qualificationBrowserConfigSource } from './qualification/browser-suite-config.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const modules = path.join(repo, 'node_modules')
const standardConfig = new URL('../playwright.config.ts', import.meta.url).href

/** Create a disposable checkout fixture that runs the real Playwright config. */
async function checkout(root, name, config = standardConfig) {
  const cwd = path.join(root, name)
  await mkdir(path.join(cwd, 'public'), { recursive: true })
  await symlink(modules, path.join(cwd, 'node_modules'), 'junction')
  await Promise.all([
    writeFile(path.join(cwd, 'package.json'), JSON.stringify({
      private: true, type: 'module', scripts: { predev: 'node gate.mjs', dev: 'vite --configLoader runner' },
    })),
    writeFile(path.join(cwd, 'vite.config.mjs'), `
      if (process.env.PROBE_SPLIT_COLOR === '1') {
        // Force an ANSI escape across two reads, where Playwright strips each chunk separately.
        const write = process.stdout.write.bind(process.stdout)
        process.stdout.write = (chunk, ...args) => {
          const escape = typeof chunk === 'string' && chunk.includes('Local')
            ? chunk.indexOf(String.fromCharCode(27))
            : -1
          if (escape < 0) return write(chunk, ...args)
          write(chunk.slice(0, escape + 2))
          setTimeout(() => write(chunk.slice(escape + 2), ...args), 100)
          return true
        }
      }
      export default {
        cacheDir: '.vite-cache',
        optimizeDeps: { noDiscovery: true },
        plugins: [{
          name: 'verify-launch-options',
          configResolved({ server }) {
            if (server.host !== '127.0.0.1' || !server.strictPort || server.port !== Number(process.env.PROBE_PORT)) {
              throw new Error('Playwright must pass the selected port, loopback host and strictPort to Vite')
            }
          },
        }],
      }
    `),
    writeFile(path.join(cwd, 'index.html'), '<!doctype html><title>Playwright isolation probe</title>'),
    writeFile(path.join(cwd, 'public/checkout.txt'), name),
    writeFile(path.join(cwd, 'probe.config.mjs'), `
      import base from ${JSON.stringify(config)}
      if (base.use.baseURL !== 'http://127.0.0.1:' + process.env.PROBE_PORT) {
        throw new Error('Expected port did not reach Playwright baseURL')
      }
      if (!base.webServer || Array.isArray(base.webServer)) {
        throw new Error('Config must start exactly one server')
      }
      export default {
        testDir: '.',
        use: base.use,
        webServer: { ...base.webServer, timeout: 20_000 },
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
  const args = [playwright, 'test', '-c', 'probe.config.mjs', '--reporter=line', '--workers=1', '--timeout=12000']
  // Discover the no-override probe without taking the shared workstation port.
  if (port === undefined) args.push('--list')
  return new Promise(resolve => {
    execFile(process.execPath, args, {
      cwd,
      timeout: 45_000,
      env: {
        ...process.env,
        PROBE_PORT: String(port ?? 1420),
        SAR_PLAYWRIGHT_PORT: port === undefined ? undefined : String(port),
        SAR_PLAYWRIGHT_REUSE_SERVER: reuse,
        ...env,
      },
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

  await t.test('standard config discovers tests on the default port without an override', async () => {
    const cwd = await checkout(root, 'default-port')
    const result = await runProbe(cwd)
    assert.equal(result.code, 0, result.output)
    assert.match(result.output, /Total: 1 test in 1 file/)
  })

  await t.test('overlapping checkouts each read their own marker', async () => {
    const [left, right] = await Promise.all([checkout(root, 'left'), checkout(root, 'right')])
    const [leftPort, rightPort] = await availablePorts(2)
    const results = await Promise.all([
      runProbe(left, leftPort, { PROBE_PEER: path.join(right, 'probe-executed') }),
      runProbe(right, rightPort, { PROBE_PEER: path.join(left, 'probe-executed') }),
    ])
    for (const result of results) assert.equal(result.code, 0, result.output)
  })

  await t.test('CI with forced color still recognises the Vite child', async () => {
    const cwd = await checkout(root, 'forced-color')
    const [port] = await availablePorts(1)
    const result = await runProbe(cwd, port, { CI: '1', FORCE_COLOR: '3', NO_COLOR: '', PROBE_SPLIT_COLOR: '1' })
    assert.equal(result.code, 0, result.output)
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
        const config = new URL(`../playwright.${suite}.config.ts`, import.meta.url).href
        const cwd = await checkout(root, suite, config)
        assertCollision(cwd, port, await runProbe(cwd, port, { reuse: '1' }))
      }
    } finally {
      await close(server)
    }
  })

  await t.test('generated qualification config starts one server and refuses explicit reuse', async () => {
    const cwd = await checkout(root, 'qualification', './qualification.config.mjs')
    await Promise.all([
      writeFile(path.join(cwd, 'playwright.config.ts'),
        `export { default, ownedWebServer } from ${JSON.stringify(standardConfig)}\n`),
      writeFile(path.join(cwd, 'qualification.config.mjs'),
        qualificationBrowserConfigSource(cwd, path.join(cwd, 'qualification-output'))),
    ])
    const server = await listen(0, 'qualification')
    const port = server.address().port
    try {
      assertCollision(cwd, port, await runProbe(cwd, port, { reuse: '1' }))
    } finally {
      await close(server)
    }
    const result = await runProbe(cwd, port, { reuse: '1' })
    assert.equal(result.code, 0, result.output)
  })

  await t.test('a foreign listener arriving during startup cannot mark the child ready', async () => {
    const cwd = await checkout(root, 'late')
    const [port] = await availablePorts(1)
    const run = runProbe(cwd, port, { PROBE_LATE_COLLISION: '1' })
    let foreign
    try {
      const childStarted = path.join(cwd, 'child-started')
      const deadline = Date.now() + 12_000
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
