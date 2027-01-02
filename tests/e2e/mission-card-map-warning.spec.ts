import { expect, test, type Page } from '@playwright/test'

import { openMissionPanel, openWorkspacePanel } from './helpers/workspace-panels'

const PASSPHRASE = 'Synthetic!Archive123'
const REASON = 'Runtime failure recorded in the incident log at 22:14.'

/**
 * With no map tiles the map warning used to be drawn over the card shown after
 * Finish, and took the clicks meant for Archive & Lock. Every click here is a
 * real one. Tiles are refused inside the test, so it never depends on a network.
 * 1180x760 is the main window's minimum size; zoomed, that window lays out in
 * fewer CSS pixels (its content is 732px high below a 28px title bar).
 */
const LAYOUTS = [
  { name: '1180x760', viewport: { width: 1180, height: 760 }, deviceScaleFactor: 1 },
  { name: '1440x900', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  { name: '1180x760 at 125% zoom', viewport: { width: 944, height: 585 }, deviceScaleFactor: 1.25 },
  { name: '1180x760 at 150% zoom', viewport: { width: 787, height: 488 }, deviceScaleFactor: 1.5 },
  { name: '1180x760 at 165% zoom', viewport: { width: 715, height: 443 }, deviceScaleFactor: 1.65 },
  { name: '1180x760 at 200% zoom', viewport: { width: 590, height: 366 }, deviceScaleFactor: 2 },
] as const
for (const { name, viewport, deviceScaleFactor } of LAYOUTS) {
  test.describe(`mission card beside the map warning at ${name}`, () => {
    test.use({ viewport, deviceScaleFactor })

    test.beforeEach(async ({ page, baseURL }) => {
      const appOrigin = new URL(baseURL!).origin
      await page.route((url) => /^https?:$/u.test(url.protocol) && url.origin !== appOrigin, (route) => route.abort())
      // Only the browser harness has this banner. Zoomed, it would take 36 to 53px of height that the desktop app keeps.
      if (deviceScaleFactor > 1) await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => {
        const style = document.createElement('style')
        style.textContent = '[data-testid="hosted-browser-testing-banner"] { display: none }'
        document.head.append(style)
      }))
      await page.goto('/?missionHarness=1')
      await page.waitForSelector('canvas', { timeout: 15_000 })
    })

    test('archives a mission with a known evidence gap', async ({ page }) => {
      await setAdminRoster(page, ['Ops Lead'])
      await finishMissionWithEvidenceGap(page, 'Known Evidence Gap')
      await expectWarningBesideCard(page, 'card alone')

      // Tracking narrows the map, which moves the warning towards the card.
      await openWorkspacePanel(page, 'tracking')
      await expectWarningBesideCard(page, 'Tracking open')
      await page.screenshot({ path: test.info().outputPath('tracking-open.png') })

      await clickWholeButton(page, 'mission-finalize-btn')
      await submitArchiveCustody(page)
      const dialog = page.getByTestId('mission-evidence-loss-dialog')
      await page.getByTestId('mission-evidence-loss-admin').selectOption('Ops Lead')
      await page.getByTestId('mission-evidence-loss-reason').fill(REASON)
      await expectWarningBesideCard(page, 'acknowledgement open')
      await clickWholeButton(page, 'mission-evidence-loss-confirm')
      await expect(dialog).toBeHidden()

      await clickWholeButton(page, 'mission-finalize-btn')
      await submitArchiveCustody(page)
      await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')
      await expectWarningBesideCard(page, 'archived')
    })

    test('keeps the gap locked with an empty admin roster until an admin is saved and acknowledges it', async ({ page }) => {
      await finishMissionWithEvidenceGap(page, 'Empty Roster Gap')
      await openWorkspacePanel(page, 'tracking')
      await expectWarningBesideCard(page, 'Tracking open')

      await clickWholeButton(page, 'mission-finalize-btn')
      await submitArchiveCustody(page)
      const dialog = page.getByTestId('mission-evidence-loss-dialog')
      await expect(dialog.getByTestId('admin-roster-empty-notice')).toBeVisible()
      await page.getByTestId('mission-evidence-loss-reason').fill(REASON)
      await expect(page.getByTestId('mission-evidence-loss-confirm')).toBeDisabled()
      await expectWarningBesideCard(page, 'empty roster')

      await dialog.getByTestId('admin-roster-open-settings').click()
      await page.getByTestId('settings-admin-roster').fill('Ops Lead')
      await page.getByTestId('settings-save').click()
      await expect(page.getByTestId('mission-evidence-loss-admin')).toHaveValue('Ops Lead')
      await clickWholeButton(page, 'mission-evidence-loss-confirm')
      await expect(dialog).toBeHidden()

      await clickWholeButton(page, 'mission-finalize-btn')
      await submitArchiveCustody(page)
      await expect(page.getByTestId('mission-governance-card')).toContainText('finalized')
    })

    test('keeps every warning, coordinate, scale and control whole with Tracking open', async ({ page }) => {
      await finishMissionWithEvidenceGap(page, 'Stacked Warnings')
      await openWorkspacePanel(page, 'tracking')
      await showLongestCoordinates(page)
      await expectNothingCovered(page, 'one warning')
      await showGpxNotice(page)
      await expectWarningBesideCard(page, 'warning and GPX notice')
      await expectNothingCovered(page, 'warning and GPX notice')
      await raiseOverlayWarnings(page)
      await expectNothingCovered(page, 'stack and GPX notice')
      await page.screenshot({ path: test.info().outputPath('stack-and-gpx.png') })

      // An operator reaches the rest of the stack with the mouse wheel.
      const region = page.getByTestId('map-degraded-alert')
      await region.hover({ position: { x: 20, y: 20 } })
      await page.mouse.wheel(0, 2_000)
      await expect.poll(() => region.evaluate((list) => {
        const last = [...list.querySelectorAll('[data-testid^="map-overlay-warning-"]')].at(-1)!
        return last.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1
      }), { message: 'the end of the last warning can be read' }).toBe(true)

      await page.getByTestId('open-coordinate-converter').click()
      await expect(page.getByRole('dialog', { name: /convert/iu })).toBeVisible()
      await page.keyboard.press('Escape')
      await page.getByTestId('basemap-menu-toggle').click()
      await expect(page.getByTestId('basemap-btn-opentopomap')).toBeVisible()
      await page.getByTestId('basemap-menu-toggle').click()
      await clickWholeButton(page, 'mission-finalize-btn')
      await expect(page.getByTestId('mission-archive-custody-dialog')).toBeVisible()
      await expectNothingCovered(page, 'archive dialog open')
    })

    // After Finish no tracking runs, so the alarm shares the map with this card only while a mission waits for Resume.
    test('keeps them whole under a tracking alarm, and resumes the mission', async ({ page }) => {
      await openMissionPanel(page)
      await page.getByTestId('mission-name-input').fill('Interrupted')
      await page.getByTestId('mission-start-btn').click()
      await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
      await page.reload()
      await page.waitForSelector('canvas', { timeout: 15_000 })
      await expect(page.getByTestId('start-screen-resume')).toBeVisible()
      await loseTracking(page)
      await openWorkspacePanel(page, 'tracking')
      await showLongestCoordinates(page)
      await showGpxNotice(page)
      await expectNothingCovered(page, 'alarm')
      if (viewport.height >= 400) await expectWarningBesideCard(page, 'alarm')
      else {
        // The one layout without room for all of it: the warning shows its first lines and scrolls in its row...
        const row = page.getByTestId('ws-mission-warnings')
        const warning = page.getByTestId('map-health-degraded')
        await expect(warning).toBeInViewport({ ratio: 0.4 })
        await row.hover()
        await page.mouse.wheel(0, 500)
        await expect.poll(() => row.evaluate((element) => element.scrollTop + element.clientHeight >= element.scrollHeight - 1)).toBe(true)
        await row.evaluate((element) => { element.scrollTop = 0 })
        await page.screenshot({ path: test.info().outputPath('alarm.png') })
        // ...and it is whole again once Tracking is closed.
        await page.getByTestId('ws-tracking-panel').getByRole('button', { name: 'Close' }).click()
        await expectWarningBesideCard(page, 'alarm, Tracking closed')
        await expectNothingCovered(page, 'alarm, Tracking closed')
      }
      await clickWholeButton(page, 'start-screen-resume-btn')
      await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
    })

    test('keeps them whole with the card alone', async ({ page }) => {
      await openMissionPanel(page)
      await showLongestCoordinates(page)
      await showGpxNotice(page)
      await expectWarningBesideCard(page, 'start card')
      await expectNothingCovered(page, 'start card')
    })

    test('measures the warnings where they are after the card is closed and reopened by keyboard', async ({ page }) => {
      await openMissionPanel(page)
      await showGpxNotice(page)
      await raiseOverlayWarnings(page)
      await expectWarningBesideCard(page, 'start card')
      await settleMap(page)

      // No pointer moves from here on: a pointer over the map renders it again and would hide a missed measurement.
      for (const round of ['first', 'second']) {
        await page.getByTestId('ws-mission-close').press('Enter')
        await expect(page.getByTestId('ws-mission-host')).toBeHidden()
        await expectWarningHeightsPublished(page, `${round} close`)
        for (const menu of ['drawing-toolbar', 'basemap-switcher'] as const) {
          const toggle = page.getByTestId(menu).locator('button[aria-expanded]').first()
          await toggle.press('Enter')
          await expect(toggle).toHaveAttribute('aria-expanded', 'true')
          await expectWarningHeightsPublished(page, `${round} close, ${menu} open`)
          await expectMenuClearOfWarnings(page, menu, `${round} close`)
          await toggle.press('Enter')
          await expect(toggle).toHaveAttribute('aria-expanded', 'false')
        }
        await page.getByTestId('ws-mission-button').press('Enter')
        await expectWarningBesideCard(page, `${round} reopen`)
        await expectWarningHeightsPublished(page, `${round} reopen`)
      }
    })

    test('puts the warning back at its usual place once the card is closed', async ({ page }) => {
      await openMissionPanel(page)
      await expectWarningBesideCard(page, 'start card')
      await page.getByTestId('ws-mission-close').click()
      await expect(page.getByTestId('ws-mission-host')).toBeHidden()
      await expect.poll(() => page.evaluate(() => {
        const map = document.querySelector('.ws-map-area')!.getBoundingClientRect()
        return Math.round(map.right - document.querySelector('[data-testid="map-degraded-alert"]')!.getBoundingClientRect().right)
      })).toBe(12)
    })
  })
}

async function setAdminRoster(page: Page, adminRoster: readonly string[]): Promise<void> {
  await page.evaluate((roster) => {
    window.localStorage.setItem('sartracker:browser-settings', JSON.stringify({ missionDefaults: { adminRoster: roster } }))
  }, adminRoster)
  await page.reload()
  await page.waitForSelector('canvas', { timeout: 15_000 })
}

async function finishMissionWithEvidenceGap(page: Page, name: string): Promise<void> {
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill(name)
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  const missionId = await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__?.readState().currentMissionId ?? null)
  expect(missionId).not.toBeNull()
  await openMissionPanel(page)
  await page.getByTestId('mission-finish-btn').click()
  await page.getByTestId('mission-finish-dialog').getByRole('button', { name: 'Confirm Finish' }).click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'idle')
  await page.evaluate((id) => window.__SARTRACKER_BROWSER_HARNESS__?.injectEvidenceLoss(id), missionId!)
  await page.reload()
  await page.waitForSelector('canvas', { timeout: 15_000 })
  await openMissionPanel(page)
}

async function raiseOverlayWarnings(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const [{ useMapOverlayWarningStore }, { createMapOverlaySyncWarning }] = await Promise.all([
      import('/src/features/map/map-overlay-warning-store.ts'),
      import('/src/lib/map-health.ts'),
    ])
    for (const family of ['tracking', 'measurements', 'drawings'] as const) {
      const warning = createMapOverlaySyncWarning(family, family)
      useMapOverlayWarningStore.getState().raiseWarning({ ...warning, registrationId: `card-fixture-${family}` as typeof warning.registrationId })
    }
  })
}

/** Waits until no map work is left that could render the warnings again by itself. */
async function settleMap(page: Page): Promise<void> {
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1_000)))
}

/** The map reserves exactly the height of the warnings it holds now, and nothing for those the card holds. */
async function expectWarningHeightsPublished(page: Page, label: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const map = document.querySelector('[data-testid="map-container"]')!.parentElement!
    return ([['map-degraded-alert', '--sar-map-alerts-height'], ['gpx-map-coverage-notice', '--sar-gpx-notice-reserve']] as const).map(([id, variable]) => {
      const element = document.querySelector(`[data-testid="${id}"]`)!
      const reserved = map.style.getPropertyValue(variable)
      if (element.parentElement !== map) return reserved === '' ? 'right' : `${id} is in the card but the map reserves ${reserved}`
      const height = element.getBoundingClientRect().height
      return Math.abs(Number(/[\d.]+/u.exec(reserved)?.[0] ?? 0) - height) < 1 ? 'right' : `${id} is ${height}px but the map reserves ${reserved || 'nothing'}`
    })
  }), { message: label, timeout: 2_000 }).toEqual(['right', 'right'])
}

/**
 * An open map menu and the returned warnings do not share any part of the map. A menu already cut to its
 * smallest usable height may reach the GPX notice in a window under 500px high: there is no room for both.
 */
async function expectMenuClearOfWarnings(page: Page, menu: string, label: string): Promise<void> {
  await expect.poll(() => page.evaluate((id) => {
    const element = document.querySelector(`[data-testid="${id}"]`)!
    const box = element.getBoundingClientRect()
    const smallest = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) * 8.5
    return ['map-degraded-alert', 'gpx-map-coverage-notice'].filter((other) => {
      if (other === 'gpx-map-coverage-notice' && window.innerHeight < 500 && box.height <= smallest + 0.5) return false
      const warning = document.querySelector(`[data-testid="${other}"]`)!.getBoundingClientRect()
      return box.left < warning.right && warning.left < box.right && box.top < warning.bottom - 0.5 && warning.top < box.bottom - 0.5
    })
  }, menu), { message: `${label}, ${menu}`, timeout: 2_000 }).toEqual([])
}

async function submitArchiveCustody(page: Page): Promise<void> {
  // The dialog opens inside the card; its heading must be reachable, not cut off above the scroll range.
  const heading = page.getByTestId('mission-archive-custody-dialog').getByRole('heading')
  const expectHeadingReachable = async () => {
    await heading.scrollIntoViewIfNeeded()
    await expect(heading).toBeInViewport({ ratio: 1 })
  }
  await expectHeadingReachable()
  await page.getByTestId('archive-passphrase').fill(PASSPHRASE)
  await page.getByTestId('archive-passphrase-confirmation').fill(PASSPHRASE)
  await clickWholeButton(page, 'archive-issue-recovery-code')
  await expect(page.getByTestId('archive-recovery-code')).toBeVisible()
  await expectHeadingReachable()
  const code = (await page.getByTestId('archive-recovery-code').innerText()).trim()
  await page.getByTestId('archive-recovery-code-confirmation').fill(code)
  await clickWholeButton(page, 'archive-finalize')
}

/** Clicks a button that can be brought wholly into view, not one showing only a sliver. */
async function clickWholeButton(page: Page, testId: string): Promise<void> {
  const button = page.getByTestId(testId)
  await button.scrollIntoViewIfNeeded()
  // Not exactly 1: a scroll in whole pixels can leave a fraction of one outside.
  await expect(button).toBeInViewport({ ratio: 0.98 })
  await button.click()
}

/** Centres the map on a position whose three readouts are as long as they get in Ireland. */
async function showLongestCoordinates(page: Page): Promise<void> {
  await page.evaluate(() => {
    const map = (window as unknown as { __SARTRACKER_MAP__: import('maplibre-gl').Map }).__SARTRACKER_MAP__
    map.jumpTo({ center: [-10.246857, 52.123456] })
  })
  await expect(page.getByTestId('coords-dms')).toContainText('10°')
}

/** Tracking that was working and has stopped answering, which raises the red alarm. */
async function loseTracking(page: Page): Promise<void> {
  await page.evaluate(() => window.__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({ devices: [], positions: [], breadcrumbs: [] }, {
    mode: 'offline', consecutiveFailures: 4, recovered: false, lastSuccessAt: new Date(Date.now() - 420_000).toISOString(),
    warning: 'Traccar server is not answering. Showing last known positions.',
  }))
  await expect(page.getByTestId('ws-alarm')).toBeVisible()
}

async function showGpxNotice(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const { useGpxStore } = await import('/src/features/gpx/gpx-store.ts')
    useGpxStore.setState({ mapCoverageNotice: 'Layout fixture: 2 of 5 GPX tracks are not shown on the map because they could not be drawn.' })
  })
  await expect(page.getByTestId('gpx-map-coverage-notice')).toBeVisible()
}

/**
 * Nothing is drawn over a coordinate, Convert, the scale, a warning or the GPX
 * notice, and none of them is cut off. Only a window too short for the scale
 * (under 480px) may leave it out, and then it is wholly absent, never part shown.
 */
async function expectNothingCovered(page: Page, label: string): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    const problems: string[] = []
    const card = at('ws-mission-host')!
    // A warning scrolled inside the card's row shows only where the row does.
    const row = at('ws-mission-warnings')?.getBoundingClientRect()
    const visible = (element: HTMLElement) => {
      const box = element.getBoundingClientRect()
      if (!row || !element.parentElement?.matches('[data-testid="ws-mission-warnings"]')) return box
      const top = Math.max(box.top, row.top)
      return new DOMRect(box.left, top, box.width, Math.max(0, Math.min(box.bottom, row.bottom) - top))
    }
    const named = [['warning', at('map-degraded-alert')], ['GPX notice', at('gpx-map-coverage-notice')], ['scale', at('map-scale-readout')],
      ['coordinate bar', at('coordinate-display')], ['card', card], ['side panel', at('ws-tracking-panel')],
      ['Maps', at('basemap-switcher')], ['alarm', at('ws-alarm')]] as const
    const shown = named.flatMap(([name, element]) => {
      const box = element ? visible(element) : null
      return element && box && box.width > 0 && box.height > 0 ? [{ name, element, box }] : []
    })
    if (!shown.some(({ name }) => name === 'scale') && window.innerHeight >= 480) problems.push('scale is missing')
    for (const [index, a] of shown.entries()) {
      for (const b of shown.slice(index + 1)) {
        // The card may sit over the side panel, and may hold the warnings in a row of its own.
        if (a.name === 'card' && b.name === 'side panel' || a.element.contains(b.element) || b.element.contains(a.element)) continue
        if (b.name === 'card' && card.contains(a.element)) continue
        if (a.name !== 'coordinate bar' && a.name !== 'scale' && card.contains(a.element) && b.name === 'side panel') continue
        if (a.box.left < b.box.right - 0.5 && b.box.left < a.box.right - 0.5 && a.box.top < b.box.bottom - 0.5 && b.box.top < a.box.bottom - 0.5) {
          problems.push(`${a.name} ${Math.round(a.box.top)}-${Math.round(a.box.bottom)} meets ${b.name} ${Math.round(b.box.top)}-${Math.round(b.box.bottom)}`)
        }
      }
    }
    // The card is not cut short while there is free height under it.
    const body = card.querySelector<HTMLElement>('.ws-mission-body')!
    const scroller = getComputedStyle(body).display === 'contents' ? card : body
    const limit = Math.min(...shown.filter(({ name }) => name === 'scale' || name === 'coordinate bar').map(({ box }) => box.top))
    if (scroller.scrollHeight > scroller.clientHeight + 1 && card.getBoundingClientRect().bottom < limit - 24) {
      problems.push(`card scrolls but stops ${Math.round(limit - card.getBoundingClientRect().bottom)}px early`)
    }
    // What an operator sees at each corner and the middle of every reading and control is that reading or control.
    const whole = ['coords-wgs84', 'coords-grid', 'coords-dms', 'open-coordinate-converter', 'gpx-map-coverage-notice']
    for (const id of whole) {
      const element = at(id)
      if (element === null) { if (id !== 'gpx-map-coverage-notice') problems.push(`${id} is missing`); continue }
      const box = visible(element)
      for (const x of [box.left + 2, (box.left + box.right) / 2, box.right - 2]) {
        for (const y of [box.top + 2, (box.top + box.bottom) / 2, box.bottom - 2]) {
          const top = document.elementFromPoint(x, y)
          if (top === null || !(element.contains(top) || top.contains(element) && top.closest('[data-testid="coordinate-display"]'))) {
            problems.push(`${id} covered at ${Math.round(x)},${Math.round(y)}`)
          }
        }
      }
    }
    return [...new Set(problems)]
  }), { message: label }).toEqual([])
}

/** The warning is announced, wholly readable and on top, and is never drawn over the card's own contents:
 * it is either apart from the card or in the card's own row for warnings. */
async function expectWarningBesideCard(page: Page, label: string): Promise<void> {
  const warning = page.getByTestId('map-health-degraded')
  await expect(warning, label).toContainText('Some tiles failed to load', { timeout: 15_000 })
  await expect(warning, label).toHaveAttribute('role', 'alert')
  await expect(warning, label).toBeInViewport({ ratio: 1 })
  await expect.poll(() => page.evaluate(() => {
    const card = document.querySelector('[data-testid="ws-mission-host"]')!.getBoundingClientRect()
    const region = document.querySelector('[data-testid="map-degraded-alert"]')!.getBoundingClientRect()
    if (card.width === 0) return 'card is closed'
    const inCard = document.querySelector('[data-testid="ws-mission-host"]')!.contains(document.querySelector('[data-testid="map-degraded-alert"]'))
    if (!inCard && region.left < card.right && card.left < region.right && region.top < card.bottom && card.top < region.bottom) {
      return `warning ${Math.round(region.left)}-${Math.round(region.right)} meets card ${Math.round(card.left)}-${Math.round(card.right)}`
    }
    const note = document.querySelector('[data-testid="map-health-degraded"]')!
    const box = note.getBoundingClientRect()
    if (box.width < 150) return `warning is only ${Math.round(box.width)} px wide`
    for (const x of [box.left + 4, box.left + box.width / 2, box.right - 4]) {
      for (const y of [box.top + 4, box.bottom - 4]) {
        const top = document.elementFromPoint(x, y)
        if (top === null || !note.contains(top)) return `warning covered at ${Math.round(x)},${Math.round(y)}`
      }
    }
    return 'apart'
  }), { message: label }).toBe('apart')
}
