import { expect, test, type Page } from '@playwright/test'

import { openMissionPanel } from './helpers/workspace-panels'

type WorkerMessage = { readonly type: string }
/** Controls the patched worker boundary. */
type WorkerControl = {
  rejectData: boolean
  rejectTiles: boolean
  /** Tile requests still reach the worker, but their answers wait in `held`. */
  holdTiles: boolean
  rejectedTiles: number
  held: Array<() => void>
}
type HarnessWindow = Window & {
  __SARTRACKER_BROWSER_HARNESS__?: {
    injectTrackingSnapshot: (snapshot: unknown) => Promise<void>
  }
  __SARTRACKER_MAP__?: {
    getSource: (id: string) => ({ actor: { sendAsync: (message: WorkerMessage, ...rest: unknown[]) => Promise<unknown> } }) | undefined
    querySourceFeatures: (id: string) => Array<{ properties: Record<string, unknown> }>
    jumpTo: (options: { center: [number, number]; zoom: number }) => void
  }
  /** What the patched worker boundary rejects or holds back. */
  __DON357_WORKER__?: WorkerControl
  /** The id of the newest fix the app has received. */
  __DON357_LATEST__?: string
}

/**
 * Sends one fresh fix for one person through the harness, as a poll would.
 * The fix counts as the newest only once the app has taken it in: until then
 * the map is right to draw the fix before it [DON-390].
 */
async function injectFix(page: Page, minute: number) {
  await page.evaluate(async (fixMinute) => {
    const timestamp = new Date(Date.now() - 60_000 + fixMinute * 1_000).toISOString()
    const id = `alpha-${fixMinute}`
    await (window as HarnessWindow).__SARTRACKER_BROWSER_HARNESS__?.injectTrackingSnapshot({
      devices: [{ device_id: 'alpha', name: 'Alpha Team', status: 'online', last_seen: timestamp, unique_id: null, category: null }],
      positions: [{
        id, device_id: 'alpha', lat: 52.1 + fixMinute * 0.0005, lon: -9.7, altitude: null, speed: null,
        battery: null, accuracy: 4, timestamp, source: 'osmand', data_origin: 'live', cache_age_seconds: null, device_cache_stale: false,
      }],
      breadcrumbs: [],
    })
    ;(window as HarnessWindow).__DON357_LATEST__ = id
  }, minute)
}

/** The position ids the map's loaded tracking tiles hold: what it can draw. */
async function drawnPositionIds(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const features = (window as HarnessWindow).__SARTRACKER_MAP__?.querySourceFeatures('tracking') ?? []
    return [...new Set(features
      .filter((feature) => feature.properties.featureKind === 'device')
      .map((feature) => String(feature.properties.sourcePositionId)))]
  })
}

/**
 * DON-357: when MapLibre's worker rejects a tracking update, the map keeps the
 * old positions and only the source fires an error. The rejection is injected
 * at the worker boundary (the source's actor), so MapLibre's own dispatch,
 * events and tile reloads run as in the field. The operator must see the
 * alarm; it must stay while the data or the tiles fail; and it must clear only
 * once the newest position is actually drawn, including after a tile errored,
 * which MapLibre's normal reload skips.
 */
test('a rejected tracking map update raises the alarm until the newest position is drawn [DON-357]', async ({ page }) => {
  await page.goto('/?missionHarness=1')
  await page.getByTestId('app-title').waitFor({ state: 'visible', timeout: 15_000 })
  await page.waitForSelector('canvas', { timeout: 15_000 })
  await openMissionPanel(page)
  await page.getByTestId('mission-name-input').fill('Map Update Mission')
  await page.getByTestId('mission-start-btn').click()
  await expect(page.getByTestId('mission-control')).toHaveAttribute('data-mission-phase', 'active')
  await page.evaluate(() => (window as HarnessWindow).__SARTRACKER_MAP__?.jumpTo({ center: [-9.7, 52.1], zoom: 12 }))
  await injectFix(page, 0)
  await expect.poll(() => drawnPositionIds(page), { timeout: 15_000 }).toEqual(['alpha-0'])
  const alarm = page.getByTestId('ws-alarm')
  await expect(alarm).toHaveCount(0)

  // Patch the worker boundary: the actor that carries data and tile requests.
  // Tile requests can be rejected, or sent on to the worker (which builds the
  // tile from the data it holds then) with the answer held back until released.
  await page.evaluate(() => {
    const source = (window as HarnessWindow).__SARTRACKER_MAP__?.getSource('tracking')
    if (source === undefined) throw new Error('No tracking source')
    const control: WorkerControl = { rejectData: true, rejectTiles: false, holdTiles: false, rejectedTiles: 0, held: [] }
    ;(window as HarnessWindow).__DON357_WORKER__ = control
    const actor = source.actor
    const send = actor.sendAsync.bind(actor)
    actor.sendAsync = (message, ...rest) => {
      if (control.rejectData && message.type === 'LD') return Promise.reject(new Error('worker rejected the update'))
      const tileRequest = message.type === 'LT' || message.type === 'RT'
      if (control.rejectTiles && tileRequest) {
        control.rejectedTiles += 1
        return Promise.reject(new Error('worker could not build the tile'))
      }
      if (control.holdTiles && tileRequest) {
        const answer = send(message, ...rest)
        return new Promise((resolve, reject) => {
          control.held.push(() => { answer.then(resolve, reject) })
        })
      }
      return send(message, ...rest)
    }
  })
  const rejectedTiles = () => page.evaluate(() => (window as HarnessWindow).__DON357_WORKER__!.rejectedTiles)
  const heldTiles = () => page.evaluate(() => (window as HarnessWindow).__DON357_WORKER__!.held.length)

  // 1. The worker rejects the update: the map still holds the old position.
  await injectFix(page, 1)
  await expect(alarm).toContainText('MAP NOT UPDATING')
  await expect(alarm).toContainText('out of date')
  await expect(page.getByTestId('ws-tracking-headline')).toHaveAttribute('data-condition', 'map')
  expect(await drawnPositionIds(page)).toEqual(['alpha-0'])

  // From here, record what the map holds, and whether every held tile answer
  // had been released, at the moment the alarm clears.
  const atClear = page.evaluate(() => new Promise<{ latest: string | undefined; drawn: string[]; released: boolean }>((resolve) => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="ws-alarm"]') !== null) return
      observer.disconnect()
      const control = (window as HarnessWindow).__DON357_WORKER__!
      const features = (window as HarnessWindow).__SARTRACKER_MAP__?.querySourceFeatures('tracking') ?? []
      resolve({
        latest: (window as HarnessWindow).__DON357_LATEST__,
        drawn: [...new Set(features
          .filter((feature) => feature.properties.featureKind === 'device')
          .map((feature) => String(feature.properties.sourcePositionId)))],
        released: !control.rejectTiles && !control.holdTiles && control.held.length === 0,
      })
    })
    observer.observe(document.body, { childList: true, subtree: true })
  }))

  // 2. The worker accepts the full resend, but every tile fails to rebuild:
  //    nothing new is drawn, so the alarm stays.
  await page.evaluate(() => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    control.rejectData = false
    control.rejectTiles = true
  })
  const rejectedBefore = await rejectedTiles()
  await injectFix(page, 2)
  await expect.poll(rejectedTiles, { timeout: 10_000 }).toBeGreaterThan(rejectedBefore)
  await expect(alarm).toContainText('MAP NOT UPDATING')
  expect(await drawnPositionIds(page)).not.toContain('alpha-2')

  // 3. Tiles build again, but their answers are held. While the failure shows,
  //    every sync resends the data in full, so tiles are rebuilt from alpha-2.
  await page.evaluate(() => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    control.holdTiles = true
    control.rejectTiles = false
  })
  await expect.poll(heldTiles, { timeout: 10_000 }).toBeGreaterThan(0)
  // A newer fix arrives and is applied; its tiles are built and held too.
  const olderAnswers = await heldTiles()
  await injectFix(page, 3)
  await expect.poll(heldTiles, { timeout: 10_000 }).toBeGreaterThan(olderAnswers)

  // 4. The older answers land first: the tiles read loaded but hold alpha-2,
  //    which the app has replaced. The alarm must stay [DON-390].
  await page.evaluate((count) => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    for (const release of control.held.splice(0, count)) release()
  }, olderAnswers)
  await expect.poll(() => drawnPositionIds(page), { timeout: 10_000 }).toContain('alpha-2')
  await expect(alarm).toContainText('MAP NOT UPDATING')

  // 5. The newer answers land: the alarm clears only once alpha-3, the newest
  //    fix the app holds, is what the map draws.
  await page.evaluate(() => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    control.holdTiles = false
    for (const release of control.held.splice(0)) release()
  })
  await expect(alarm).toHaveCount(0)
  const cleared = await atClear
  expect(cleared.released).toBe(true)
  expect(cleared.latest).toBe('alpha-3')
  expect(cleared.drawn).toEqual(['alpha-3'])
})
