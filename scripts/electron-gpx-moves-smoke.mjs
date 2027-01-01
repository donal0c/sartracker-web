#!/usr/bin/env node
// Run with the packaged validation executable path. No network or operator files.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { _electron as electron } from 'playwright'
import { resumeRecoveredMission } from './mission-recovery.mjs'
import { openWorkspacePanel } from './workspace-panels.mjs'

assert.ok(process.argv[2], 'Pass the packaged Electron executable path.')
const executablePath = path.resolve(process.argv[2])
const output = path.resolve(process.argv[3] ?? 'tmp/gpx-move-smoke')
await mkdir(output, { recursive: true })
for (const mode of ['resume', 'manual', 'repair', 'repair-defer']) await exercise(mode)

/** Fail before source capture, reopen into recovery, decide, then verify on another restart. */
async function exercise(mode) {
  const temp = await mkdtemp(path.join(tmpdir(), 'gpx-move-'))
  const profile = path.join(temp, 'profile')
  const root = path.join(temp, 'teams')
  const source = path.join(root, 'SA1-Team.gpx')
  const target = path.join(root, 'SA1', path.basename(source))
  const env = { ...process.env, SARTRACKER_ELECTRON_USER_DATA_PATH: profile, SARTRACKER_ELECTRON_BLOCK_NETWORK: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  let app
  let page
  const control = id => page.getByTestId(id)
  const data = n => '<gpx version="1.1"><trk><trkseg><trkpt lat="51.96" lon="-9.7"/>' +
    '<trkpt lat="51.97" lon="-9.7' + n + '"/></trkseg></trk></gpx>'

  /** Use only the temporary profile. Never attach to a running desktop session. */
  async function launch(reopen) {
    await app?.close()
    app = await electron.launch({ executablePath, env, timeout: 30000 })
    const archive = await app.evaluate(({ app }) => app.getAppPath())
    assert.ok(archive.endsWith('.asar'))
    page = await app.firstWindow()
    page.setDefaultTimeout(15000)
    await page.setViewportSize({ width: 1180, height: 760 })
    if (reopen) {
      await resumeRecoveredMission(page, { timeoutMs: 15000 })
      await openWorkspacePanel(page, 'tools')
    } else {
      console.log(mode, 'package SHA256', createHash('sha256').update(await readFile(archive)).digest('hex'))
      await control('app-title').waitFor()
    }
  }

  /** Capture the actual recovery control and visible operator message. */
  async function proof(id, label) {
    await control(id).evaluate(el => el.scrollIntoView({ block: 'center' }))
    await page.screenshot({ path: path.join(output, mode + '-' + label + '.png') })
  }

  try {
    await mkdir(profile)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(source, data(1))
    await writeFile(path.join(root, 'SA1', 'Hill.gpx'), data(2))
    await launch(false)
    await openWorkspacePanel(page, 'mission')
    await control('mission-name-input').fill('Synthetic GPX move')
    await control('mission-start-btn').click()
    await openWorkspacePanel(page, 'tools')
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
    }, root)
    await control('gpx-watch-folder').click()
    await control('gpx-import-summary').filter({ hasText: '1 on map' }).waitFor()
    await control('gpx-area-open').click()
    await control('gpx-area-root').selectOption({ value: root })
    await control('gpx-area-preview').click()
    await control('gpx-area-enable').click()
    await control('gpx-import-summary').filter({ hasText: '2 on map' }).waitFor()
    await control('gpx-area-list').click()
    await control('gpx-move-source').selectOption({ value: source })
    await control('gpx-move-suggest').click()
    await control('gpx-move-preview').click()
    await proof('gpx-move-confirm', 'preview')
    await control('gpx-move-cancel').click()
    assert.equal(await readFile(source, 'utf8'), data(1))
    await assert.rejects(readFile(target), { code: 'ENOENT' })
    await control('gpx-move-preview').click()
    await control('gpx-move-confirm').waitFor()
    await writeFile(target, 'collision', { flag: 'wx' })
    await control('gpx-move-confirm').click()
    await control('gpx-import-status').filter({ hasText: 'in use' }).waitFor()
    assert.equal(await readFile(target, 'utf8'), 'collision')
    assert.equal(await readFile(source, 'utf8'), data(1))
    await unlink(target)
    await control('gpx-move-preview').click()
    // Fail only the exact synthetic file. No application test switches are needed.
    await app.evaluate((_, file) => {
      const fs = process.getBuiltinModule('node:fs/promises')
      const rename = fs.rename
      fs.rename = async (...args) => {
        if (args[0] === file) throw new Error('Simulated interruption before capture')
        return rename(...args)
      }
    }, source)
    await control('gpx-move-confirm').click()
    await control('gpx-move-resume').waitFor()
    if (mode.startsWith('repair')) {
      await app.close()
      app = undefined
      const mirrors = (await readdir(profile)).filter(name => /^gpx-presence-.*\.json(\.backup)?$/u.test(name))
      assert.equal(mirrors.length, 2)
      for (const name of mirrors) await writeFile(path.join(profile, name), '{broken')
    }
    await launch(true)
    await control('gpx-source-warning').filter({ hasText: /incomplete/i }).waitFor()
    if (mode.startsWith('repair')) {
      await control('gpx-source-warning').filter({ hasText: /damaged/i }).waitFor()
      await control('gpx-import-summary').filter({ hasText: '2 filtered or missing' }).waitFor()
      await proof('gpx-source-warning', 'damaged')
      await page.getByRole('button', { name: 'GPX groups and days', exact: true }).click()
      await page.getByRole('button', { name: 'Repair GPX file status' }).click()
      await control('gpx-import-status').filter({ hasText: 'repaired' }).waitFor()
      await control('gpx-source-warning').filter({ hasText: /move incomplete/i }).waitFor()
      await control('gpx-import-summary').filter({ hasText: '1 on map, 1 filtered' }).waitFor()
      assert.equal((await readdir(profile)).filter(name => name.includes('.damaged-')).length, 2)
      await proof('gpx-source-warning', 'held')
    }
    await control('gpx-area-open').click()
    await control('gpx-area-root').selectOption({ value: root })
    await proof('gpx-move-resume', 'pending')
    assert.equal(await readFile(source, 'utf8'), data(1))
    assert.equal(await readFile(target, 'utf8'), data(1))
    if (mode === 'manual' || mode === 'repair-defer') {
      await control('gpx-move-defer').click()
      await control('gpx-move-defer-confirm').click()
      await control('gpx-source-warning').filter({ hasText: /manual recovery/i }).waitFor()
      if (mode === 'repair-defer') {
        // Simulate external removal of the temporary duplicate link only.
        assert.equal(await readFile(source, 'utf8'), data(1))
        assert.equal(await readFile(target, 'utf8'), data(1))
        await unlink(target)
        await control('gpx-area-list').click()
        const option = control('gpx-move-source').locator('option').filter({ hasText: 'SA1-Team.gpx' })
        await proof('gpx-move-source', 'held-after-defer')
        assert.equal(await option.count(), 0)
        await control('gpx-rescan-watches').click()
        await option.waitFor({ state: 'attached' })
        await control('gpx-import-summary').filter({ hasText: '2 on map' }).waitFor()
      }
      await launch(true)
      await control('gpx-source-warning').filter({ hasText: /manual recovery/i }).waitFor()
      await proof('gpx-source-warning', 'recorded')
      assert.equal(await readFile(source, 'utf8'), data(1))
    } else {
      await control('gpx-move-resume').click()
      await control('gpx-import-status').filter({ hasText: 'Moved GPX file' }).waitFor()
      await control('gpx-import-list').filter({ hasText: 'SA1/SA1-Team.gpx' }).waitFor()
      await control('gpx-source-warning').filter({ hasText: 'GPX files unverified' }).waitFor()
      await control('gpx-area-list').click()
      const option = control('gpx-move-source').locator('option').filter({ hasText: 'SA1-Team.gpx' })
      await proof('gpx-move-source', 'unverified')
      assert.equal(await option.count(), 0)
      await control('gpx-rescan-watches').click()
      await option.waitFor({ state: 'attached' })
      await launch(true)
      await control('gpx-import-list').filter({ hasText: 'SA1/SA1-Team.gpx' }).waitFor()
      await control('gpx-import-summary').filter({ hasText: '2 on map' }).waitFor()
      await control('gpx-source-warning').waitFor({ state: 'hidden' })
      await assert.rejects(readFile(source), { code: 'ENOENT' })
    }
    if (mode === 'repair-defer') await assert.rejects(readFile(target), { code: 'ENOENT' })
    else assert.equal(await readFile(target, 'utf8'), data(1))
    console.log(mode, 'PASS cancellation, collision, interruption, recovery and second restart')
  } catch (error) {
    await page?.screenshot({ path: path.join(output, mode + '-failed.png') }).catch(() => undefined)
    throw error
  } finally {
    await app?.close()
    await rm(temp, { recursive: true, force: true })
  }
}
