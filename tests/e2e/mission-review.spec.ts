import { expect, test, type Page } from '@playwright/test'
import path from 'node:path'
import { openMissionPanel, openMissionReview, openWorkspacePanel, pressPauseResume } from './helpers/workspace-panels'

const SYNTHETIC_ARCHIVE_PASSPHRASE = 'Synthetic!Archive123'

test.describe('M15 mission review workspace', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/?missionHarness=1')
    const title = page.getByTestId('app-title')
    await title.waitFor({ state: 'visible', timeout: 10000 })
    await expect(title).toContainText('SAR Tracker')
    await page.waitForSelector('canvas', { timeout: 15000 })
    await openMissionPanel(page)
    await page.getByTestId('mission-name-input').fill('Review Mission')
    await page.getByTestId('mission-start-btn').click()
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  })

  test('shows mission details, audit history, and opens archive paths', async ({ page }) => {
    await createMarker(page, { name: 'Boot Print', typeLabel: 'Clue', position: { x: 460, y: 260 } })
    await createSearchArea(page, 'Finalized Area')
    await injectTrackingSnapshot(page)

    await openMissionPanel(page)

    await page.getByTestId('mission-finish-btn').click()
    await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
    await finalizeWithSyntheticArchiveCustody(page)

    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()
    await expect(page.getByTestId('mission-review-workspace').getByText('Review Mission', { exact: true })).toBeVisible()
    await expect
      .poll(async () => page.getByTestId('mission-review-workspace').textContent(), {
        timeout: 10000,
      })
      .toContain('finalized')
    await expect(page.getByTestId('mission-review-workspace')).toContainText('Mission Finalized')
    await expect(page.getByTestId('mission-review-workspace')).toContainText('Boot Print')

    await page.getByRole('button', { name: 'Search Passes', exact: true }).click()
    await expect(page.getByTestId('search-operations-workspace')).toContainText('Finalized Area')
    await expect(page.getByTestId('search-operations-read-only')).toContainText(
      'finished or finalized mission is permanently read-only',
    )
    await expect(page.getByTestId('search-assignment-record')).toBeDisabled()
    await expect(page.getByTestId('search-pass-record')).toBeDisabled()

    await page.getByRole('button', { name: 'Mission Details', exact: true }).click()

    await page.getByTestId(/mission-review-open-path-/).first().click()
    await expect(page.getByTestId('mission-review-path-feedback')).toContainText('Opened')

    const openedPaths = await page.evaluate(() => {
      const raw = window.sessionStorage.getItem('sartracker:browser-harness')
      if (raw === null) {
        return []
      }

      const parsed = JSON.parse(raw) as { openedPaths?: string[] }
      return parsed.openedPaths ?? []
    })

    expect(openedPaths.some((openedPath) => openedPath.endsWith('.sararch'))).toBe(true)
  })

  test('DON-176: Review is docked and leaves active-mission controls operable', async ({ page }) => {
    // Open Review while a mission is active. The docked workspace must NOT cover
    // or intercept the mission-control rail or the map underneath.
    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()

    // No full-screen "Close workspace" backdrop should be intercepting clicks.
    await expect(page.getByRole('button', { name: 'Close workspace' })).toHaveCount(0)

    // The docked review surface is explicitly marked read-only for operators.
    await expect(page.getByTestId('mission-review-docked-readonly-note')).toBeVisible()

    // Critical active-mission controls remain operable WITHOUT closing Review.
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeEnabled()
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')

    // The map remains clickable (marker dialog opens) while Review stays open.
    // The docked panel moves the map aside (DON-368), so the whole map beside it
    // is clear; right-click its middle.
    await page.getByTestId('map-container').click({ button: 'right' })
    await expect(page.getByTestId('marker-dialog')).toBeVisible()
    await page.getByTestId('marker-dialog').getByRole('button', { name: 'Cancel' }).click()

    // Review is still open the whole time.
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()

    // Esc must still close docked Review even though focus has left the panel
    // (the map click above moved focus out). Docked mode is non-modal, so this
    // relies on a document-level Escape handler, not a panel-scoped one.
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('mission-review-workspace')).toBeHidden()
  })

  test('finishing a mission while Review is open fences Search Pass entry [DON-279]', async ({
    page,
  }) => {
    await createSearchArea(page, 'Finish Fence Area')
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Search Passes', exact: true }).click()

    await expect(page.getByTestId('search-operation-area')).toBeEnabled()
    await expect(page.getByTestId('search-operations-read-only')).toHaveCount(0)

    await openMissionPanel(page)

    await page.getByTestId('mission-finish-btn').click()
    await page
      .getByTestId('mission-finish-dialog')
      .getByRole('button', { name: 'Confirm Finish' })
      .click()

    await expect(page.getByTestId('search-operations-read-only')).toContainText(
      'finished or finalized mission is permanently read-only',
    )
    await expect(page.getByTestId('search-operation-area')).toBeDisabled()
    await expect(page.getByTestId('search-pass-record')).toBeDisabled()
  })

  test('DON-203: Escape closes only the top dialog over docked Review', async ({ page }) => {
    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()
    await expect(page.getByTestId('mission-review-docked-readonly-note')).toBeVisible()

    await page.getByTestId('map-container').click({ button: 'right' })
    await expect(page.getByTestId('marker-dialog')).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('marker-dialog')).toBeHidden()
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('mission-review-workspace')).toBeHidden()
  })

  test('DON-203: Escape closes only the active-mission confirmation over docked Review', async ({
    page,
  }) => {
    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()

    await openMissionPanel(page)

    await page.getByTestId('mission-finish-btn').click()
    await expect(page.getByTestId('mission-finish-dialog')).toBeVisible()

    await page.keyboard.press('Escape')
    await expect(page.getByTestId('mission-finish-dialog')).toBeHidden()
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()
  })

  test('stores tracking positions without creating new telemetry audit echoes [DON-245]', async ({
    page,
  }) => {
    await createMarker(page, { name: 'Boot Print', typeLabel: 'Clue', position: { x: 460, y: 260 } })
    // Inject tracking positions. Position truth belongs in the position store, not duplicate events.
    await injectTrackingSnapshot(page)

    await openMissionReview(page)
    await expect(page.getByTestId('mission-review-workspace')).toBeVisible()

    const auditLog = page.getByTestId('mission-review-event-log')
    await expect(auditLog).toBeVisible()

    // Operator-meaningful events are shown; tracking telemetry is hidden by default.
    await expect(auditLog).toContainText('Marker Created')
    await expect(auditLog).not.toContainText('position_recorded')
    await expect(auditLog).not.toContainText('device_updated')

    // Enabling legacy telemetry does not fabricate echoes for newly stored positions.
    await page.getByTestId('mission-review-telemetry-toggle').locator('input').check()
    await expect(auditLog).not.toContainText('position_recorded')
    await expect(auditLog).not.toContainText('device_updated')
    await expect(auditLog).toContainText('Marker Created')

    // Disabling the toggle returns to the operator-only view.
    await page.getByTestId('mission-review-telemetry-toggle').locator('input').uncheck()
    await expect(auditLog).not.toContainText('position_recorded')
    await expect(auditLog).toContainText('Marker Created')
  })

  test('filters marker log rows and shows selected marker detail', async ({ page }) => {
    await createMarker(page, { name: 'Boot Print', typeLabel: 'Clue', position: { x: 440, y: 220 } })
    await createMarker(page, { name: 'Loose Scree', typeLabel: 'Hazard', position: { x: 560, y: 310 } })

    await openMissionReview(page)
    await page.getByRole('button', { name: 'Marker Log' }).click()
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-review-marker-log')).toBeVisible()

    await page.getByTestId('mission-review-marker-search').fill('Boot')
    await expect(page.getByTestId('mission-review-marker-log')).toContainText('Boot Print')
    await expect(page.getByTestId('mission-review-marker-log')).not.toContainText('Loose Scree')

    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('Boot Print')
    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('Footprint')

    await page.getByTestId('mission-review-marker-search').fill('')
    await page.getByTestId('mission-review-marker-type-filter').selectOption('hazard')
    await expect(page.getByTestId('mission-review-marker-log')).toContainText('Loose Scree')
    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('Loose Scree')
  })

  test('DON-278: live Pause and Resume preserve an unsubmitted replay time exactly', async ({ page }) => {
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    const historicalDraft = '2026-08-28T12:00'
    await openMissionPanel(page)
    await page.getByTestId('mission-replay-time').fill(historicalDraft)
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'paused')
    await expect(page.getByTestId('mission-replay-time')).toHaveValue(historicalDraft)
    await pressPauseResume(page)
    await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    await expect(page.getByTestId('mission-replay-time')).toHaveValue(historicalDraft)
    await page.getByTestId('mission-replay-seek').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText(
      'Replay — data known at selected time',
    )
    await expect(page.getByTestId('mission-replay-time')).toHaveValue(historicalDraft)
    await expect(page.getByTestId('mission-replay-reconstructed-state')).toContainText(
      'Known by 28/08/2026, 12:00:00',
    )
    await expect(page.getByTestId('mission-replay-map')).toBeVisible()
    await expect(page.getByTestId('mission-replay-map')).toContainText('Historical evidence only')
    await expect(page.getByTestId('mission-replay-map').locator('canvas')).toBeVisible()
  })

  test('DON-278: replay is explicitly data-known-at-T while live controls remain operable', async ({ page }) => {
    await injectTrackingSnapshot(page)
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.importGpxFiles([{
        sourcePath: '/tracks/replay-dated.gpx',
        fileName: 'replay-dated.gpx',
        contents: `<gpx version="1.1"><trk><trkseg>
          <trkpt lat="52" lon="-9.7"><time>2026-04-10T16:50:00Z</time></trkpt>
          <trkpt lat="52.01" lon="-9.71"><time>2026-04-10T16:55:00Z</time></trkpt>
        </trkseg></trk></gpx>`,
      }])
    })
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()

    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Live map context')
    await openMissionPanel(page)
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeEnabled()
    await page.getByTestId('mission-replay-seek').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText(
      'Replay — data known at selected time',
    )
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('4 / 4 dated points')
    await expect(page.getByTestId('mission-replay-reconstructed-state')).toContainText('Known by')
    await expect(page.getByTestId('mission-replay-reconstructed-state')).toContainText(
      'lifecycle active',
    )
    await expect(page.getByTestId('mission-replay-exact-track-evidence')).toContainText('Traccar fixTime')
    await expect(page.getByTestId('mission-replay-exact-track-evidence')).toContainText('GPX source time')
    await expect(page.getByTestId('mission-replay-display-filters')).toContainText(
      'never alter reconstructed mission state',
    )
    await page.getByTestId('mission-replay-device-filter-alpha').check()
    await page.getByTestId('mission-replay-apply-filters').click()
    const acceptedReplayTime = await page.getByTestId('mission-replay-time').inputValue()
    await expect(page.getByTestId('mission-replay-exact-track-evidence')).toContainText('Traccar fixTime')
    await expect(page.getByTestId('mission-replay-exact-track-evidence')).toContainText('GPX source time')
    await expect(page.getByTestId('mission-replay-limitation-browser_harness_version_history_unavailable')).toBeVisible()
    await expect(page.getByTestId('mission-pause-resume-btn')).toBeEnabled()

    await page.getByRole('button', { name: 'Mission Details', exact: true }).click()
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await expect(page.getByTestId('mission-replay-time')).toHaveValue(acceptedReplayTime)
    await expect(page.getByTestId('mission-replay-device-filter-alpha')).toBeChecked()

    await page.getByTestId('mission-replay-return-live').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Live map context')
  })

  test('DON-431: overlapping batches remain inspectable at different zooms while basemap tiles stall', async ({ page }) => {
    await inspectOverlappingReplay(page, false)
  })

  test('DON-450: marker, current and batched dots remain ordered during label reloads', async ({ page }) => {
    await inspectOverlappingReplay(page, true)
  })

  /** Exercise the original stalled map and a forced overlap between filter and label work. */
  async function inspectOverlappingReplay(page: Page, withMarker: boolean) {
    const errors: Error[] = []
    page.on('pageerror', error => errors.push(error))
    // Hold the first tile's label work across two real filter changes. MapLibre
    // 5.22 can lose the raw tile on the second reparse before the first completes.
    if (withMarker) await page.evaluate(() => {
      // The browser store omits object history. Feed a synthetic retained marker
      // to the real projector alongside the harness's two batches of fixes.
      window.Worker = class extends Worker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options)
          if (!String(url).includes('replay-map-worker')) return
          const send = this.postMessage.bind(this)
          this.postMessage = (data: { finish?: boolean }) => send(data.finish ? { ...data, objects: [{
            object_type: 'marker', object_id: 'clue', operation: 'created',
            state: { id: 'clue', name: 'Boot Print', type: 'clue', lon: -9, lat: 52 },
          }] } : data)
        }
      }
      const live = (window as Window & { __SARTRACKER_MAP__?: import('maplibre-gl').Map }).__SARTRACKER_MAP__!
      const prototype = Object.getPrototypeOf(live.style) as typeof live.style
      const getGlyphs = prototype.getGlyphs
      let firstTile: string | undefined
      let changes = 0
      prototype.getGlyphs = async function (id, params) {
        if (params.source === 'review-evidence') {
          firstTile ??= params.tileID.key
          if (params.tileID.key === firstTile && changes < 2) {
            const panel = document.querySelector<HTMLElement>('[data-testid="mission-replay-map"]')!
            if (!changes) this.map.on('zoomend', () => { panel.dataset.zoom = String(this.map.getZoom()) })
            const gpx = [...panel.querySelectorAll('label')].find(label => label.textContent?.includes('Dated GPX'))!
            gpx.querySelector('input')!.click()
            panel.dataset.filterChanges = String(++changes)
            await new Promise(resolve => setTimeout(resolve, 300))
          }
        }
        return getGlyphs.call(this, id, params)
      }
    })
    // Keep raster requests pending until the test page closes. Replay
    // evidence and clicks must work even when the map cannot reach idle.
    let stalledTiles = 0
    await page.context().route('https://tile.opentopomap.org/**', () => { stalledTiles++ })
    await page.evaluate(async () => {
      const start = Date.parse('2026-04-10T16:00:00.000Z')
      await window.__SARTRACKER_BROWSER_HARNESS__!.injectTrackingSnapshot({
        devices: ['alpha', 'bravo'].map((device_id) => ({ device_id, name: device_id, status: 'online' as const,
          last_seen: '2026-04-10T17:00:00.000Z', unique_id: null, category: null })),
        positions: [],
        breadcrumbs: Array.from({ length: 1_000 }, (_, i) => ({
          id: 'dot-' + i, device_id: i % 2 ? 'bravo' : 'alpha', lat: 52, lon: -9,
          altitude: null, speed: null, battery: null, accuracy: null,
          timestamp: new Date(start + i * 1_000).toISOString(),
          source: null, data_origin: 'live' as const, cache_age_seconds: null, device_cache_stale: false,
        })),
      })
    })
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await page.getByTestId('mission-replay-seek').click()
    const map = page.getByTestId('mission-replay-map')
    await expect(map).toContainText('1,000 / 1,000 selected-time records read')
    const popup = map.locator('.sar-map-popup')
    const current = /(?:alpha · last known at selected time 2026-04-10T16:16:38|bravo · last known at selected time 2026-04-10T16:16:39)\.000Z/
    const inspect = async (label: string | RegExp) => {
      await expect(async () => {
        const canvas = map.locator('canvas')
        await canvas.scrollIntoViewIfNeeded()
        const position = await canvas.evaluate((node) => ({ x: node.clientWidth / 2, y: node.clientHeight / 2 }))
        await canvas.click({ position })
        await expect(popup).toContainText(label, { timeout: 1_000 })
      }).toPass({ timeout: 10_000 })
    }
    if (withMarker) {
      await expect(map).toHaveAttribute('data-filter-changes', '2')
      await inspect('Boot Print')
      await map.getByLabel('Markers and drawings').uncheck()
    }
    await inspect(current)
    expect(stalledTiles).toBeGreaterThan(0)
    await map.getByLabel('Current at selected time').uncheck()
    await expect(popup).toHaveCount(0)
    await inspect('bravo 2026-04-10T16:16:39.000Z')
    await popup.locator('button').click()
    await map.getByRole('button', { name: 'Zoom out' }).click()
    if (withMarker) await expect(map).toHaveAttribute('data-zoom', '14')
    await inspect('bravo 2026-04-10T16:16:39.000Z')
    await map.getByLabel('Current at selected time').check()
    await inspect(current)
    if (withMarker) {
      await map.getByLabel('Markers and drawings').check()
      await inspect('Boot Print')
      await map.getByLabel('Markers and drawings').uncheck()
    }
    await map.getByLabel('Current at selected time').uncheck()
    await inspect('bravo 2026-04-10T16:16:39.000Z')
    await map.getByLabel('Breadcrumbs').uncheck()
    await expect(popup).toHaveCount(0)
    await page.getByTestId('mission-replay-return-live').click()
    await expect(map).toHaveCount(0)
    expect(errors).toEqual([])
  }

  test('DON-278: browser replay later then earlier restores the exact 500-point page', async ({ page }) => {
    await page.evaluate(async () => {
      const harness = window.__SARTRACKER_BROWSER_HARNESS__
      if (harness === undefined) throw new Error('Browser harness API unavailable.')
      const start = Date.parse('2026-04-10T16:00:00.000Z')
      await harness.injectTrackingSnapshot({
        devices: [{
          device_id: 'paging-team', name: 'Paging Team', status: 'online',
          last_seen: '2026-04-10T17:00:00.000Z', unique_id: null, category: null,
        }],
        positions: [],
        breadcrumbs: Array.from({ length: 502 }, (_, index) => ({
          id: `paging-fix-${index}`,
          device_id: 'paging-team',
          lat: 52 + index / 1_000_000,
          lon: -9.7,
          altitude: null,
          speed: null,
          battery: null,
          accuracy: null,
          timestamp: new Date(start + index * 1_000).toISOString(),
          source: null,
          data_origin: 'live' as const,
          cache_age_seconds: null,
          device_cache_stale: false,
        })),
      })
    })
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await openMissionPanel(page)
    await page.getByTestId('mission-replay-seek').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('500 / 502 dated points')
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Showing dated points 1–500 of 502')

    await page.getByTestId('mission-replay-load-more').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('2 / 502 dated points')
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Showing dated points 501–502 of 502')

    await page.getByTestId('mission-replay-load-previous').click()
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('500 / 502 dated points')
    await expect(page.getByTestId('mission-replay-workspace')).toContainText('Showing dated points 1–500 of 502')
  })

  test('DON-278: browser replay rejects a future selected time like packaged Electron', async ({ page }) => {
    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await openMissionPanel(page)
    await page.getByTestId('mission-replay-time').fill('2099-01-01T12:00')
    await page.getByTestId('mission-replay-seek').click()

    await expect(page.getByTestId('mission-replay-error')).toContainText(
      'Mission replay selected time cannot be in the future.',
    )
    await expect(page.getByTestId('mission-replay-error')).toContainText(
      'The live map has not been changed.',
    )
  })

  test('DON-278: retired GPX is absent from later browser replay like packaged Electron', async ({ page }) => {
    await openWorkspacePanel(page, 'tools')
    await page.evaluate(async () => {
      await window.__SARTRACKER_BROWSER_HARNESS__?.importGpxFiles([{
        sourcePath: '/tracks/retired-replay.gpx',
        fileName: 'retired-replay.gpx',
        contents: `<gpx version="1.1"><trk><trkseg>
          <trkpt lat="52" lon="-9.7"><time>2026-04-10T16:50:00Z</time></trkpt>
          <trkpt lat="52.01" lon="-9.71"></trkpt>
        </trkseg></trk></gpx>`,
      }])
    })
    await expect(page.getByTestId('gpx-import-list')).toContainText('retired-replay')
    await page.getByTestId('gpx-import-list').getByRole('button', { name: 'Retire' }).click()
    await expect(page.getByTestId('gpx-import-status')).toContainText(
      'Its evidence remains in mission history.',
    )

    await openMissionReview(page)
    await page.getByRole('button', { name: 'Replay', exact: true }).click()
    await openMissionPanel(page)
    await page.getByTestId('mission-replay-seek').click()

    await expect(page.getByTestId('mission-replay-exact-track-evidence')).toContainText(
      'No precisely dated track evidence was known and eligible at this time.',
    )
    await expect(page.getByTestId('mission-replay-static-gpx-evidence')).toContainText(
      'No static GPX evidence was eligible at this time.',
    )
  })

  test('shows marker evidence and audit metadata in review flows', async ({ page }) => {
    await createMarker(page, {
      name: 'Evidence Cache',
      typeLabel: 'Clue',
      position: { x: 470, y: 250 },
      updatedBy: 'Ops Lead',
      coordinatorIds: 'C1, C2',
      attachmentPath: path.resolve('tests/fixtures/marker-evidence.txt'),
    })

    await openMissionReview(page)
    await page.getByRole('button', { name: 'Marker Log' }).click()

    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('Evidence Cache')
    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('Ops Lead')
    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('C1, C2')
    await expect(page.getByTestId('mission-review-marker-detail')).toContainText('marker-evidence.txt')
    await expect(page.getByTestId('mission-review-marker-history')).toContainText('Marker Created')

    await openMissionPanel(page)
    await page.getByTestId('mission-review-marker-open-attachment').click()
    await expect.poll(async () => {
      return page.evaluate(() => {
        const raw = window.sessionStorage.getItem('sartracker:browser-harness')
        if (raw === null) {
          return []
        }

        const parsed = JSON.parse(raw) as { openedPaths?: string[] }
        return parsed.openedPaths ?? []
      })
    }).toContainEqual(expect.stringContaining('marker-evidence.txt'))
  })
})

async function finalizeWithSyntheticArchiveCustody(page: Page): Promise<void> {
  await page.getByTestId('mission-finalize-btn').click()
  const dialog = page.getByTestId('mission-archive-custody-dialog')
  await expect(dialog).toBeVisible()
  await page.getByTestId('archive-passphrase').fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
  await page
    .getByTestId('archive-passphrase-confirmation')
    .fill(SYNTHETIC_ARCHIVE_PASSPHRASE)
  await page.getByTestId('archive-issue-recovery-code').click()
  const recoveryCode = (await page.getByTestId('archive-recovery-code').innerText()).trim()
  await page.getByTestId('archive-recovery-code-confirmation').fill(recoveryCode)
  await page.getByTestId('archive-finalize').click()
  await expect(dialog).toBeHidden()
}

async function createMarker(
  page: import('@playwright/test').Page,
  options: {
    readonly name: string
    readonly typeLabel: 'Clue' | 'Hazard'
    readonly position: { readonly x: number; readonly y: number }
    readonly updatedBy?: string
    readonly coordinatorIds?: string
    readonly attachmentPath?: string
  },
) {
  await page.getByTestId('map-container').click({ button: 'right', position: options.position })

  const dialog = page.getByTestId('marker-dialog')
  await expect(dialog).toBeVisible()
  await page.getByTestId('marker-name-input').fill(options.name)
  await dialog.getByText(options.typeLabel, { exact: true }).click()

  if (options.typeLabel === 'Clue') {
    await page.getByTestId('marker-clue-type-input').selectOption('Footprint')
  } else {
    await page.getByTestId('marker-hazard-type-input').selectOption('Cliff/Drop-off')
  }

  if (options.updatedBy !== undefined) {
    await page.getByTestId('marker-updated-by-input').fill(options.updatedBy)
  }

  if (options.coordinatorIds !== undefined) {
    await page.getByTestId('marker-coordinator-ids-input').fill(options.coordinatorIds)
  }

  if (options.attachmentPath !== undefined) {
    await page.getByTestId('marker-attachment-input').setInputFiles(options.attachmentPath)
    await expect(page.getByTestId('marker-attachment-summary')).toContainText('marker-evidence.txt')
  }

  await page.getByTestId('marker-save-btn').scrollIntoViewIfNeeded()
  await page.getByTestId('marker-save-btn').click()
  await expect(dialog).toBeHidden()
}

async function createSearchArea(page: import('@playwright/test').Page, name: string) {
  await page.getByTestId('drawing-toolbar-expand').click()
  await page.getByTestId('drawing-tool-search_area').click({ force: true })
  // In the new layout the map starts at the window's left edge, under the open
  // Map Tools list; draw to its right so no click lands on a tool button.
  await page.locator('.maplibregl-canvas').first().click({ position: { x: 700, y: 180 }, force: true })
  await page.locator('.maplibregl-canvas').first().click({ position: { x: 850, y: 220 }, force: true })
  await page.locator('.maplibregl-canvas').first().click({ position: { x: 740, y: 340 }, force: true })
  await page.locator('.maplibregl-canvas').first().click({
    position: { x: 740, y: 340 },
    button: 'right',
    force: true,
  })
  await page.getByTestId('drawing-name-input').fill(name)
  await page.getByTestId('drawing-save-btn').click()
}

async function injectTrackingSnapshot(page: import('@playwright/test').Page) {
  await page.evaluate(async () => {
    const harness = window.__SARTRACKER_BROWSER_HARNESS__
    if (harness === undefined) {
      throw new Error('Browser harness API unavailable.')
    }

    await harness.injectTrackingSnapshot({
      devices: [
        {
          device_id: 'alpha',
          name: 'Alpha Team',
          status: 'online',
          last_seen: '2026-04-10T17:00:00.000Z',
          unique_id: null,
          category: null,
        },
      ],
      positions: [
        {
          id: 'pos-alpha',
          device_id: 'alpha',
          lat: 51.99917,
          lon: -9.74406,
          altitude: null,
          speed: 3.5,
          battery: 82,
          accuracy: null,
          timestamp: '2026-04-10T17:00:00.000Z',
          source: null,
          data_origin: 'live',
          cache_age_seconds: null,
          device_cache_stale: false,
        },
      ],
      breadcrumbs: [
        {
          id: 'crumb-alpha',
          device_id: 'alpha',
          lat: 51.9989,
          lon: -9.7444,
          altitude: null,
          speed: 3.1,
          battery: 83,
          accuracy: null,
          timestamp: '2026-04-10T16:58:00.000Z',
          source: null,
          data_origin: 'live',
          cache_age_seconds: null,
          device_cache_stale: false,
        },
      ],
    })
  })
}
