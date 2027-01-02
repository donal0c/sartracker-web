import { expect, test } from '@playwright/test'
import { openMissionSections } from './helpers/mission-sections'
import { expandAllLayers } from './helpers/layers'
import { readFileSync } from 'node:fs'
import { captureAndRegister, captureElementAndRegister } from './visual/helpers/verification-manifest'
import { startMission } from './visual/helpers/test-setup'
import { closeMissionPanel, openMissionPanel, openMissionReview, openWorkspacePanel } from './helpers/workspace-panels'

test.describe('M22 GPX import parity', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1&missionModel=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('GPX Mission')
    await page.getByTestId('mission-start-btn').click()
    await openMissionSections(page, ['outings'])
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('gpx-import-panel')).toBeVisible()
  })

  test('warns about GPX position gaps in the list, on the map and in Replay [DON-527]', async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 760 })
    await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([{
      sourcePath: '/tracks/gaps.gpx', fileName: 'gaps.gpx',
      contents: '<gpx><trk><trkseg>' + [0, 1, 2, 3, 4, 5, 6, 7].map(index =>
        `<trkpt lat="${index === 5 ? 100 : 52 + index / 100}" lon="-9"><time>2026-03-01T10:0${index}:00Z</time>`
        + (index === 2 ? '<fix>none</fix>' : '') + '</trkpt>').join('') + '</trkseg></trk></gpx>',
    }]))
    await expect(page.getByTestId('gpx-import-list')).toContainText('GPX gaps')
    await expect(page.getByTestId('gpx-map-coverage-notice')).toContainText('Do not assume coverage')
    await page.getByTestId('gpx-import-list').scrollIntoViewIfNeeded()
    await test.info().attach('GPX map warning', { body: await page.screenshot(), contentType: 'image/png' })
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await page.getByTestId('mission-replay-seek').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('6 / 6 dated points')
    await expect(page.getByTestId('mission-replay-map')).toContainText('GPX gaps')
    await page.getByTestId('mission-replay-map').getByRole('status').first().scrollIntoViewIfNeeded()
    await test.info().attach('GPX Replay map', { body: await page.screenshot(), contentType: 'image/png' })
    const warning = page.getByTestId('mission-replay-limitation-gpx_position_gap')
    await expect(warning).toContainText('GPX gaps')
    await warning.scrollIntoViewIfNeeded()
    await test.info().attach('GPX Replay warning', { body: await page.screenshot(), contentType: 'image/png' })
  })

  test('refuses a queued retirement when the same GPX file changes [DON-459]', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1100 })
    const id = await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__!
      const file = {
        sourcePath: '/tracks/ridge.gpx', fileName: 'ridge.gpx',
        contents: '<gpx><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="53" lon="-9"/></trkseg></trk></gpx>',
      }
      await harness.importGpxFiles([file])
      const { getBrowserHarnessStore } = await import('/src/features/browser-validation/browser-harness-store.ts')
      const store = getBrowserHarnessStore()
      const retire = store.deleteGpxImport
      // Publish a replacement after the click, just before the store acts.
      Object.assign(store, {
        async deleteGpxImport(...args: Parameters<typeof retire>) {
          Object.assign(store, { deleteGpxImport: retire })
          await harness.importGpxFiles([{ ...file, contents: file.contents.replace('53', '54') }])
          return retire(...args)
        },
      })
      return harness.readState().gpxImports[0]!.id
    })
    const retire = page.getByTestId('gpx-import-list').getByRole('button', { name: 'Retire' })
    await retire.click()
    const warning = page.getByTestId('gpx-refused-change')
    await expect(warning).toContainText(/ridge was not retired.*choose again/)
    await expect(retire).toBeVisible()
    expect(await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.readState().gpxImports))
      .toMatchObject([{ id, revision_sequence: 2, retired_at: null }])
    await captureElementAndRegister(page, 'gpx-import-panel', {
      testId: 'gpx-stale-retirement', testName: 'Refused GPX retirement', area: 'layers', severity: 'high',
      verificationPrompt: 'The warning names ridge, explains how to choose again and leaves the track listed.',
      playwrightAssertions: ['Retirement refused', 'Replacement remains active'],
    })
    await retire.click()
    await expect(warning).toHaveCount(0)
    await expect(retire).toHaveCount(0)
  })

  test('restores the chosen retired track without a file, even with repeated names [DON-323]', async ({ page }) => {
    await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles(
      ['north', 'south'].map((folder, index) => ({
        sourcePath: '/tracks/' + folder + '/team.gpx', fileName: 'team.gpx',
        contents: `<gpx><trk><trkseg><trkpt lat="52.${index}" lon="-9"/><trkpt lat="53" lon="-9"/></trkseg></trk></gpx>`,
      })),
    ))
    const active = page.getByTestId('gpx-import-list')
    const retire = active.getByRole('button', { name: 'Retire' })
    await expect(retire).toHaveCount(2)
    await retire.first().click()
    await page.getByRole('button', { name: 'Retired tracks', exact: true }).click()
    const retired = page.getByTestId('gpx-retired-list')
    await expect(retired.getByRole('button', { name: 'Restore' })).toHaveCount(1)
    await retire.click()
    await expect(retired.getByRole('button', { name: 'Restore' })).toHaveCount(2)
    await captureElementAndRegister(page, 'gpx-retired-list', {
      testId: 'gpx-retired-tracks', testName: 'Choose between same-name retired tracks', area: 'layers', severity: 'high',
      verificationPrompt: 'Both north and south file paths and retirement times should be readable. Each row has its own Restore button.',
      playwrightAssertions: ['Two retired tracks have Restore buttons'],
    })
    const south = retired.getByRole('listitem').filter({ hasText: '/tracks/south/team.gpx' })
    await south.getByRole('button', { name: 'Restore' }).click()
    await expect(retired).toContainText('/tracks/north/team.gpx')
    await expect(retired).not.toContainText('/tracks/south/team.gpx')
    await expect(retire).toHaveCount(1)
    await expect(page.getByTestId('gpx-import-panel')).toContainText('1 listed · 1 on map')
    await retired.getByRole('button', { name: 'Restore' }).click()
    await expect(retired).toContainText('No retired tracks')
    await expect(retire).toHaveCount(2)
  })

  test('publishes successful files around a malformed source and names the failure [DON-274]', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1200 })
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([
        { sourcePath: '/tracks/before.gpx', fileName: 'before.gpx', contents: '<gpx><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="53" lon="-9"/></trkseg></trk></gpx>' },
        { sourcePath: '/tracks/malformed.gpx', fileName: 'malformed.gpx', contents: '<gpx><trk><trkseg><trkpt lat="52" lon="-9"/><trkpt lat="53" lon="-9"/></trkseg><wrapper><trkseg><trkpt lat="51" lon="-8"/></trkseg></wrapper></trk></gpx>' },
        { sourcePath: '/tracks/after.gpx', fileName: 'after.gpx', contents: '<gpx><trk><trkseg><trkpt lat="52" lon="-8"/><trkpt lat="53" lon="-8"/></trkseg></trk></gpx>' },
      ])
    })
    await expect(page.getByTestId('gpx-import-list')).toContainText('before')
    await expect(page.getByTestId('gpx-import-list')).toContainText('after')
    await expect(page.getByTestId('gpx-import-panel')).toContainText('2 listed · 2 on map')
    await expect(page.getByTestId('gpx-import-error')).toContainText('malformed.gpx')
    await expect(page.getByTestId('gpx-import-files')).not.toContainText('Importing')
    await closeMissionPanel(page)
    await page.getByTestId('gpx-import-panel').scrollIntoViewIfNeeded()
    await captureAndRegister(page, {
      testId: 'repair-train-b-partial-batch', testName: 'Malformed file does not hide valid imports', area: 'layers', severity: 'critical',
      verificationPrompt: 'Verify the GPX panel: 1. Count says 2 listed · 2 on map. 2. Both before and after tracks appear. 3. An error names malformed.gpx. 4. Import control no longer says Importing. Browser controls may be disabled.',
      playwrightAssertions: ['Valid files before and after malformed source remain visible', 'Failed filename visible', 'Batch settles'],
    })
  })

  test('warns on the main screen about an unseen GPX problem until it is seen or dismissed [DON-528]', async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 640 })
    /** Ends one GPX action with a problem, as a slow import does after its panel closed. */
    const failImport = (mission: 'open' | 'earlier') => page.evaluate(async (which) => {
      const gpx = await import('/src/features/gpx/gpx-store.ts')
      const request = which === 'open'
        ? gpx.beginGpxAction(gpx.useGpxStore.getState().activeMissionId, 'GPX Mission')
        : gpx.beginGpxAction('earlier-mission', 'First Mission')
      gpx.recordGpxActionResult(request, { tone: 'problem', message: 'GPX import could not import 1 GPX file: ridge.gpx: No track points.' })
    }, mission)
    const warning = page.getByTestId('gpx-problem-indicator')
    const closeTools = () => page.getByTestId('ws-tools-panel').getByRole('button', { name: 'Close' }).click()
    await closeTools()
    await expect(warning).toHaveCount(0)

    await failImport('open')
    await expect(warning).toContainText('GPX PROBLEM in this mission')
    await warning.click()
    await expect(page.getByTestId('gpx-import-status')).toBeInViewport()
    await expect(warning).toHaveCount(0)
    await closeTools()
    await expect(warning).toHaveCount(0)

    // A problem that arrives behind Settings or a dialog is not seen until the cover closes.
    const unseen = () => page.evaluate(async () => {
      const gpx = await import('/src/features/gpx/gpx-store.ts')
      const state = gpx.useGpxStore.getState()
      return state.actionResults.find((entry) => entry.missionId === state.activeMissionId)?.unseen
    })
    await openWorkspacePanel(page, 'tools')
    for (const cover of ['open-settings-workspace', 'open-coordinate-converter']) {
      await page.getByTestId(cover).click()
      const dialog = page.locator('[role="dialog"][aria-modal="true"]')
      await expect(dialog).toBeVisible()
      await failImport('open')
      await page.waitForTimeout(1200)
      expect(await unseen()).toBe(true)
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect.poll(unseen).toBe(false)
    }
    await closeTools()
    await expect(warning).toHaveCount(0)

    await failImport('earlier')
    await expect(warning).toContainText('GPX PROBLEM in mission “First Mission”')
    await expect(warning).toBeInViewport({ ratio: 1 })
    await captureAndRegister(page, {
      testId: 'gpx-problem-panel-closed', testName: 'Unseen GPX problem with the panel closed', area: 'layers', severity: 'high',
      verificationPrompt: 'On one line at the top of the map a warning says GPX PROBLEM in mission “First Mission” and to open the GPX panel. It is fully readable and covers no other warning.',
      playwrightAssertions: ['Warning names First Mission', 'Warning is fully in view at 1180x640'],
    })
    await warning.click()
    const late = page.getByTestId('gpx-late-problem')
    await expect(late).toContainText('For mission “First Mission”: GPX import could not import 1 GPX file: ridge.gpx')
    await expect(late).toBeInViewport({ ratio: 1 })
    await captureAndRegister(page, {
      testId: 'gpx-problem-panel-open', testName: 'Another mission\'s GPX problem in the panel', area: 'layers', severity: 'high',
      verificationPrompt: 'The GPX panel shows a red line starting For mission “First Mission”, naming ridge.gpx and why, with a Dismiss button. It does not point at other details.',
      playwrightAssertions: ['Late problem names its mission, file and reason', 'Late problem is fully in view at 1180x640'],
    })
    await page.getByTestId('gpx-late-problem-dismiss').click()
    await closeTools()
    await expect(warning).toHaveCount(0)
  })

  test('renders imported GPX tracks in the panel, layer catalog, review workspace, and map source', async ({
    page,
  }) => {
    await openMissionPanel(page)
    await page.getByTestId('outing-label-input').fill('Team Alpha outing')
    await page.getByTestId('outing-start-btn').click()
    await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) {
        throw new Error('Browser harness API unavailable.')
      }

      await harness.importGpxFiles([
        {
          sourcePath: '/tracks/alpha.gpx',
          fileName: 'alpha.gpx',
          contents: `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="playwright">
  <trk>
    <trkseg>
      <trkpt lat="52.0000" lon="-9.7000"></trkpt>
      <trkpt lat="52.0100" lon="-9.7100"></trkpt>
    </trkseg>
  </trk>
</gpx>`,
        },
      ])
    })

    // The outing was started in Mission; the GPX panel is in Tools (DON-341).
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('gpx-import-list')).toContainText('alpha')
    await expect(page.getByTestId('gpx-import-panel')).toContainText('1 listed · 1 on map')
    const importId = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__
      ?.readState().gpxImports.find((entry) => entry.display_name === 'alpha')?.id ?? null)
    expect(importId).not.toBeNull()
    await expect(page.getByTestId('gpx-outing-assigned-by')).toHaveAttribute('maxlength', '120')
    await page.getByTestId('gpx-outing-assigned-by').fill('Coordinator One')
    await page.getByTestId(`gpx-import-outing-${importId}`).selectOption({ label: 'Team Alpha outing' })
    await expect(page.getByTestId('gpx-import-status')).toContainText('new evidence revision')
    await expect.poll(async () => page.evaluate(() => {
      const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
      const imported = state?.gpxImports.find((entry) => entry.display_name === 'alpha')
      const outing = state?.outings.find((entry) => entry.label === 'Team Alpha outing')
      return { matches: imported?.outing_id === outing?.id, revision: imported?.revision_sequence }
    })).toEqual({ matches: true, revision: 2 })

    await openWorkspacePanel(page, 'layers')
    await expandAllLayers(page)
    await expect(page.getByTestId('layer-tree')).toContainText('GPX Tracks')
    await expect(page.getByTestId('layer-tree')).toContainText('alpha')

    // Only items open the inspector now; the track's heading folds instead (DON-341).
    await page.getByTestId(`layer-select-feature-gpx-${importId}`).click()
    // Was the heading's layer kind (gpx_tracks); the item's details name its source file.
    await expect(page.getByTestId('layer-inspector')).toContainText('/tracks/alpha.gpx')

    await expect.poll(async () => {
      return page.evaluate(() => {
        const map = (window as Window & {
          __SARTRACKER_MAP__?: {
            querySourceFeatures: (sourceId: string) => unknown[]
          }
        }).__SARTRACKER_MAP__
        return map?.querySourceFeatures('mission-gpx-imports').length ?? 0
      })
    }, { timeout: 10000 }).toBeGreaterThan(0)

    await openMissionReview(page)
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()
    await expect(page.getByTestId('mission-review-workspace')).toContainText('GPX Imports')
    await expect(page.getByTestId('mission-review-workspace')).toContainText('GPX Import Created')
    await expect(page.getByTestId('mission-review-workspace')).toContainText('/tracks/alpha.gpx')
  })

  test('GPX Show on map waits for the save, says when it fails, and only shows the chosen track on retry [DON-411]', async ({ page }) => {
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([{
        sourcePath: '/tracks/tomies.gpx', fileName: 'tomies.gpx',
        contents: `<?xml version="1.0" encoding="UTF-8"?><gpx version="1.1" creator="playwright"><trk><trkseg>
          <trkpt lat="52.0000" lon="-9.7000"></trkpt><trkpt lat="52.0100" lon="-9.7100"></trkpt></trkseg></trk></gpx>`,
      }])
    })
    const importId = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__
      ?.readState().gpxImports.find((entry) => entry.display_name === 'tomies')?.id ?? null)
    expect(importId).not.toBeNull()
    // Look at the track, so "rendered" means drawn on screen.
    await page.evaluate(() => (window as Window & { __SARTRACKER_MAP__?: {
      jumpTo: (options: { center: [number, number]; zoom: number }) => void
    } }).__SARTRACKER_MAP__?.jumpTo({ center: [-9.705, 52.005], zoom: 13 }))
    const drawnTrackIds = () => page.evaluate(() => {
      const map = (window as Window & { __SARTRACKER_MAP__?: {
        getLayer: (id: string) => unknown
        queryRenderedFeatures: (options: { layers: string[] }) => { properties: { gpxImportId: string } }[]
      } }).__SARTRACKER_MAP__
      if (map?.getLayer('mission-gpx-imports-line') === undefined) return []
      return [...new Set(map.queryRenderedFeatures({ layers: ['mission-gpx-imports-line'] }).map((part) => part.properties.gpxImportId))]
    })
    await expect.poll(drawnTrackIds, { timeout: 10_000 }).toEqual([importId])

    // The operator (or an older saved layer state) turns GPX Tracks off in Layers.
    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-visibility-group-gpx-tracks').click()
    await expect.poll(drawnTrackIds, { timeout: 10_000 }).toEqual([])

    // This later track is hidden by the group alone.
    const siblingId = await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__!
      await harness.importGpxFiles([{
        sourcePath: '/tracks/circuit.gpx', fileName: 'circuit.gpx',
        contents: '<gpx><trk><trkseg><trkpt lat="52.001" lon="-9.701"/><trkpt lat="52.011" lon="-9.711"/></trkseg></trk></gpx>',
      }])
      return harness.readState().gpxImports.find((entry) => entry.display_name === 'circuit')?.id
    })
    expect(siblingId).toBeDefined()

    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('gpx-import-panel')).toContainText('2 listed · 0 on map, 2 hidden in Layers')
    await expect(page.getByTestId(`gpx-map-visibility-${importId}`)).toContainText('Hidden on map')

    await page.evaluate(async () => {
      const { useLayerCatalogStore } = await import('/src/features/layers/layer-catalog-store.ts')
      const controller = useLayerCatalogStore.getState().controller
      if (controller === null) throw new Error('Layer catalog is not running.')
      useLayerCatalogStore.setState({ controller: {
        ...controller,
        setVisibilities: () => new Promise((_resolve, reject) => {
          document.body.dataset.testGpxSaveHeld = 'true'
          window.addEventListener('refuse-gpx-save', () => {
            useLayerCatalogStore.setState({ controller })
            reject(new Error('disk unavailable'))
          }, { once: true })
        }),
      } })
    })

    const show = page.getByTestId(`gpx-show-on-map-${importId}`)
    await show.click()
    await expect(show).toBeDisabled()
    await expect(page.locator('body')).toHaveAttribute('data-test-gpx-save-held', 'true')
    await expect.poll(drawnTrackIds).toEqual([])
    await page.evaluate(() => window.dispatchEvent(new Event('refuse-gpx-save')))
    const warning = page.getByTestId('gpx-visibility-error')
    await expect(warning).toContainText('could not be saved (disk unavailable)')
    await expect(warning).toBeInViewport({ ratio: 1 })
    const message = await warning.textContent()
    await expect.poll(drawnTrackIds).toEqual([])
    await test.info().attach('GPX visibility save refused', { body: await page.screenshot(), contentType: 'image/png' })

    await openWorkspacePanel(page, 'layers')
    await expect(page.getByTestId('layer-visibility-error')).toHaveText(message ?? '')
    await expect(page.getByTestId('layer-visibility-group-gpx-tracks')).not.toBeChecked()
    await openWorkspacePanel(page, 'tools')
    await expect(warning).toBeVisible()
    await show.click()
    await expect.poll(drawnTrackIds, { timeout: 10_000 }).toEqual([importId])
    await expect(page.getByTestId(`gpx-map-visibility-${siblingId}`)).toContainText('Hidden on map')
    await expect(warning).toBeHidden()
  })

  test('keeps exact GPX geometry and settles import when the outing ends [AUD-01 AUD-05 AUD-10]', async ({ page }) => {
    const source = readFileSync('tests/fixtures/gpx-extension-fidelity.gpx', 'utf8')
      .replace('>Ridge party<', '><![CDATA[Ridge party]]><')
    await openMissionPanel(page)
    await page.getByTestId('outing-label-input').fill('Import race outing')
    await page.getByTestId('outing-start-btn').click()
    await expect(page.getByTestId('active-outing-label')).toBeVisible()
    await page.evaluate((contents) => {
      const original = crypto.subtle.digest.bind(crypto.subtle)
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      crypto.subtle.digest = async (...args) => { await gate; return await original(...args) }
      const pending = window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([
        { sourcePath: '/tracks/fidelity.gpx', fileName: 'fidelity.gpx', contents },
      ])
      Object.assign(window, { releaseGpxDigest: () => { crypto.subtle.digest = original; release?.() }, pendingGpxImport: pending })
    }, source)
    // GPX is in Tools and End Outing in Mission; one side panel shows at a time (DON-341).
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('gpx-import-files')).toContainText('Importing')
    await openMissionPanel(page)
    await page.getByTestId('outing-end-btn').click()
    await expect(page.getByTestId('outing-no-active-notice')).toBeVisible()
    await page.evaluate(async () => {
      const gate = window as unknown as { releaseGpxDigest(): void; pendingGpxImport: Promise<unknown> }
      gate.releaseGpxDigest()
      await gate.pendingGpxImport
    })
    await openWorkspacePanel(page, 'tools')
    await expect(page.getByTestId('gpx-import-files')).not.toContainText('Importing')
    await expect(page.getByTestId('gpx-import-panel')).toContainText('1 listed · 1 on map')
    const geometry = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__!.readState().gpxImports[0].geometry_json)
    expect(JSON.parse(geometry)).toEqual({ type: 'MultiLineString', coordinates: [[[-9.7, 52], [-9.701, 52.001]]] })
    await closeMissionPanel(page)
    await page.getByTestId('gpx-import-panel').scrollIntoViewIfNeeded()
    await captureAndRegister(page, {
      testId: 'repair-train-b-gpx-settlement', testName: 'GPX import settles after End Outing', area: 'layers', severity: 'critical',
      verificationPrompt: 'Verify the visible GPX panel: 1. Its count says 1 listed · 1 on map. 2. The import control says Import Files, not Importing. 3. The imported track fidelity is visible. 4. There is no import error banner. Browser-only controls may correctly be disabled.',
      playwrightAssertions: ['Outing ended during held import', 'Import settled', 'One import shown', 'Geometry contains exactly two canonical source points'],
    })
  })

  test('reports competing admission and allows a clean retry after settlement [DON-274]', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1200 })
    const contents = readFileSync('tests/fixtures/gpx-extension-fidelity.gpx', 'utf8')
    await page.evaluate((source) => {
      const original = crypto.subtle.digest.bind(crypto.subtle)
      let release: (() => void) | undefined
      const gate = new Promise<void>((resolve) => { release = resolve })
      crypto.subtle.digest = async (...args) => { await gate; return await original(...args) }
      const pending = window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([
        { sourcePath: '/tracks/first.gpx', fileName: 'first.gpx', contents: source },
      ])
      Object.assign(window, { releaseGpxDigest: () => { crypto.subtle.digest = original; release?.() }, pendingGpxImport: pending })
    }, contents)
    await expect(page.getByTestId('gpx-import-files')).toContainText('Importing')
    await page.evaluate(async (source) => {
      await window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([
        { sourcePath: '/tracks/second.gpx', fileName: 'second.gpx', contents: source },
      ])
    }, contents)
    await expect(page.getByTestId('gpx-import-error')).toContainText('This request was not imported')
    await page.evaluate(async () => {
      const gate = window as unknown as { releaseGpxDigest(): void; pendingGpxImport: Promise<unknown> }
      gate.releaseGpxDigest()
      await gate.pendingGpxImport
    })
    await expect(page.getByTestId('gpx-import-error')).toHaveCount(0)
    await expect(page.getByTestId('gpx-import-list')).toContainText('first')
    await expect(page.getByTestId('gpx-import-files')).not.toContainText('Importing')
    await page.evaluate(async (source) => {
      await window.__SARTRACKER_BROWSER_HARNESS__!.importGpxFiles([
        { sourcePath: '/tracks/second.gpx', fileName: 'second.gpx', contents: source.replace('52.001', '52.002') },
      ])
    }, contents)
    await expect(page.getByTestId('gpx-import-list')).toContainText('second')
    await expect(page.getByTestId('gpx-import-panel')).toContainText('2 listed · 2 on map')
    await expect(page.getByTestId('gpx-import-error')).toHaveCount(0)
    await closeMissionPanel(page)
    await page.getByTestId('gpx-import-panel').scrollIntoViewIfNeeded()
    await captureAndRegister(page, {
      testId: 'repair-train-b-admission-recovery', testName: 'Competing import retry succeeds', area: 'layers', severity: 'critical',
      verificationPrompt: 'Verify the GPX panel: 1. No red import error remains. 2. Import Files is visible rather than Importing. 3. The count is 2 listed · 2 on map and both first and second tracks are visible.',
      playwrightAssertions: ['Competing request visibly refused while busy', 'Temporary error clears at settlement', 'Retry imports second file successfully'],
    })
  })

  test('shows retained interrupted-import provenance after runtime recovery [DON-274]', async ({ page }) => {
    await page.evaluate(() => {
      window.__SARTRACKER_BROWSER_HARNESS__?.injectGpxImportIssues([{
        batch_id: 'interrupted-batch',
        file_name: 'team-alpha.gpx',
        reason: 'Import was interrupted after source bytes were retained.',
        rejection_count: 3,
        recorded_at: '2026-08-27T10:00:00.000Z',
        projection_warnings: ['file_name_truncated'],
      }])
    })

    await expect(page.getByTestId('gpx-import-error')).toContainText(
      '1 persisted GPX import issue',
    )
    await expect(page.getByTestId('gpx-import-issues')).toContainText('team-alpha.gpx')
    await expect(page.getByTestId('gpx-import-issues')).toContainText(
      'interrupted after source bytes were retained',
    )
    await expect(page.getByTestId('gpx-import-issues')).toContainText(
      '3 rejected point/segment records retained with the exact source',
    )
    await expect(page.getByTestId('gpx-import-issues')).toContainText(
      'Some retained issue fields were shortened for safe display',
    )
  })

  test('pages imported GPX projections without accumulating renderer evidence [DON-274] [DON-533]', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1180, height: 760 })
    await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) throw new Error('Browser harness API unavailable.')
      await harness.importGpxFiles(Array.from({ length: 45 }, (_, index) => {
        const suffix = String(index).padStart(2, '0')
        return {
          sourcePath: `/tracks/paged-${suffix}.gpx`,
          fileName: `paged-${suffix}.gpx`,
          contents: `<gpx version="1.1"><trk><trkseg><trkpt lat="52.${suffix}" lon="-9.70" /><trkpt lat="52.${suffix}" lon="-9.71" /></trkseg></trk></gpx>`,
        }
      }))
    })

    await expect(page.getByTestId('gpx-import-pagination')).toContainText(
      'More imported evidence is available',
    )
    await expect(page.getByTestId('gpx-import-list')).toContainText('paged-00')
    await expect(page.getByTestId('gpx-import-list')).not.toContainText('paged-25')
    const summary = page.getByTestId('gpx-import-summary')
    await expect(summary).toContainText('45 active tracks')
    await expect(summary).toContainText('Page 1 · 25 tracks on this page')
    await expect(page.locator('[data-testid^="gpx-import-color-"][data-testid$="-hex"]').first()).toHaveValue('#FF0000')

    await page.getByTestId('gpx-import-next-page').click()

    await expect(page.getByTestId('gpx-import-pagination')).toContainText('This is the final page')
    await expect(page.getByTestId('gpx-import-list')).toContainText('paged-25')
    await expect(page.getByTestId('gpx-import-list')).not.toContainText('paged-00')
    await expect(summary).toContainText('45 active tracks')
    await expect(summary).toContainText('Page 2 · 20 tracks on this page')
    await expect(page.getByTestId('gpx-import-list')).toContainText('paged-44')
    await summary.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('gpx-counts-1180.png') })

    await page.getByTestId('gpx-import-first-page').click()
    await expect(page.getByTestId('gpx-import-list')).toContainText('paged-00')
  })

  test('DON-194: changes individual GPX colours and keeps the layer tree readable on smaller displays', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) {
        throw new Error('Browser harness API unavailable.')
      }

      await harness.importGpxFiles([
        {
          sourcePath: '/tracks/alpha.gpx',
          fileName: 'alpha.gpx',
          contents: `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="playwright">
  <trk><trkseg>
    <trkpt lat="52.0000" lon="-9.7000"></trkpt>
    <trkpt lat="52.0100" lon="-9.7100"></trkpt>
  </trkseg></trk>
</gpx>`,
        },
        {
          sourcePath: '/tracks/bravo.gpx',
          fileName: 'bravo.gpx',
          contents: `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="playwright">
  <trk><trkseg>
    <trkpt lat="52.0200" lon="-9.7200"></trkpt>
    <trkpt lat="52.0300" lon="-9.7300"></trkpt>
  </trkseg></trk>
</gpx>`,
        },
      ])
    })

    const alphaImportId = await page.evaluate(() => {
      const state = window.__SARTRACKER_BROWSER_HARNESS__?.readState()
      return state?.gpxImports.find((entry) => entry.display_name === 'alpha')?.id ?? null
    })
    expect(alphaImportId).not.toBeNull()

    const alphaColour = page.getByTestId(`gpx-import-color-${alphaImportId}`)
    await expect(alphaColour).toBeVisible()
    await alphaColour.getByTestId(`gpx-import-color-${alphaImportId}-hex`).fill('#F032E6')
    await alphaColour.getByTestId(`gpx-import-color-${alphaImportId}-hex`).blur()

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const map = (window as Window & {
            __SARTRACKER_MAP__?: {
              querySourceFeatures: (sourceId: string) => Array<{ properties?: Record<string, unknown> }>
            }
          }).__SARTRACKER_MAP__
          const feature = map
            ?.querySourceFeatures('mission-gpx-imports')
            .find((candidate) => candidate.properties?.displayName === 'alpha')
          return feature?.properties?.color ?? null
        }),
      )
      .toBe('#F032E6')

    await openWorkspacePanel(page, 'layers')
    await page.getByTestId('layer-expand-group-gpx-tracks').click()

    const alphaRow = page
      .locator('[data-testid^="layer-row-layer-gpx-"]')
      .filter({ hasText: 'alpha' })
    const alphaCheckbox = alphaRow.locator('input[type="checkbox"]')
    const checkboxBox = await alphaCheckbox.boundingBox()
    expect(checkboxBox?.width).toBeGreaterThanOrEqual(20)
    expect(checkboxBox?.height).toBeGreaterThanOrEqual(20)

    const alphaLabel = alphaRow.locator('button').filter({ hasText: 'alpha' })
    const labelFontSize = await alphaLabel.evaluate((element) =>
      Number.parseFloat(window.getComputedStyle(element).fontSize),
    )
    expect(labelFontSize).toBeGreaterThanOrEqual(14)
    const layerPanelOverflow = await page.getByTestId('layer-panel').evaluate((element) => ({
      clientWidth: element.clientWidth,
      scrollWidth: element.scrollWidth,
    }))
    expect(layerPanelOverflow.scrollWidth).toBeLessThanOrEqual(layerPanelOverflow.clientWidth + 1)
  })
})

test('a late GPX problem moves nothing under the pointer in People or on the map [DON-528]', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 640 })
  await page.goto('/?missionHarness=1')
  await page.waitForFunction(() => window.__SARTRACKER_BROWSER_HARNESS__ !== undefined)
  await startMission(page, 'GPX Mission')
  await page.evaluate(async () => {
    const people = [{ id: 'alpha', minutesAgo: 1 }, { id: 'bravo', minutesAgo: 20 }].map((person) => ({
      ...person, seen: new Date(Date.now() - person.minutesAgo * 60_000).toISOString() }))
    await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
      devices: people.map(({ id, seen }) => ({ device_id: id, name: id, status: 'online', last_seen: seen, unique_id: null, category: null })),
      positions: people.map(({ id, seen }) => ({ id: `report-${id}`, device_id: id, lat: 51.99917, lon: -9.74406, altitude: null,
        speed: null, battery: null, accuracy: null, timestamp: seen, source: null, data_origin: 'live' as const,
        cache_age_seconds: null, device_cache_stale: false })),
      breadcrumbs: [],
    })
  })
  await openWorkspacePanel(page, 'people')
  const controls = ['ws-all-positions', 'ws-position-alpha', 'ws-trail-alpha', 'ws-position-bravo', 'ws-trail-bravo',
    'ws-person-bravo', 'basemap-menu-toggle', 'drawing-toolbar-expand']
  for (const id of controls) await expect(page.getByTestId(id)).toBeVisible()
  /** Where each control, and the map itself, is drawn. */
  const places = async () => [...await Promise.all(controls.map((id) => page.getByTestId(id).boundingBox())),
    await page.locator('canvas').first().boundingBox()]
  const before = await places()

  await page.evaluate(async () => {
    const gpx = await import('/src/features/gpx/gpx-store.ts')
    gpx.recordGpxActionResult(gpx.beginGpxAction('earlier-mission', 'First Mission '.repeat(12).trim()), { tone: 'problem', message: 'GPX import failed.' })
  })
  const warning = page.getByTestId('gpx-problem-indicator')
  await expect(warning).toBeInViewport({ ratio: 1 })
  expect(await places()).toEqual(before)
  // A long mission name is cut short, so the warning stays on one line and its last words stay readable.
  expect((await warning.boundingBox())!.height).toBeLessThan(24)
  await expect(warning.getByText('Open the GPX panel for details.')).toBeInViewport({ ratio: 1 })
  await captureAndRegister(page, {
    testId: 'gpx-problem-over-map', testName: 'Late GPX problem with People open', area: 'layers', severity: 'high',
    verificationPrompt: 'One amber line at the top of the map says GPX PROBLEM in mission “First Mission…, cut short, then Open the GPX panel for details. Maps, Map Tools, the zoom buttons and the People panel are not covered.',
    playwrightAssertions: ['People and map controls did not move', 'Warning is one line and fully in view at 1180x640'],
  })
  await warning.click()
  await expect(page.getByTestId('gpx-late-problem')).toBeInViewport()
})
