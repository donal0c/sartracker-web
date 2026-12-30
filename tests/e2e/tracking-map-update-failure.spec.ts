import { expect, test, type Page } from '@playwright/test'

import { openMissionPanel } from './helpers/workspace-panels'

type WorkerMessage = { readonly type: string; readonly data?: { readonly source?: unknown; readonly uid?: unknown } }
/** A tracking tile answer held back, tagged with the newest fix the worker held when building it. */
type HeldTile = { readonly builtFrom: string; readonly uid: number; readonly release: () => void }
/** Controls the patched worker boundary, for the tracking source only. */
type WorkerControl = {
  rejectData: boolean
  rejectTiles: boolean
  /** Tile requests still reach the worker, but their answers wait in `held`. */
  holdTiles: boolean
  rejectedTiles: number
  /** The newest fix in the tracking data last sent to the worker. */
  lastSentFix: string
  held: HeldTile[]
  /** Tracking tile requests MapLibre is still waiting on (not answered, not aborted). */
  inflight: number
  /** Per tile uid, labels of answers that reached MapLibre, in order, not yet applied. */
  arrived: Record<string, string[]>
  /**
   * Per tile uid, the newest fix in the data its last applied answer was
   * built from: what the map draws there. The worker builds a tile from the
   * data it holds when the request reaches it, and handles messages in order.
   */
  applied: Record<string, string>
}
type TileWithData = { uid: number; loadVectorData: (...args: unknown[]) => unknown }
type HarnessWindow = Window & {
  __SARTRACKER_BROWSER_HARNESS__?: {
    injectTrackingSnapshot: (snapshot: unknown) => Promise<void>
  }
  __SARTRACKER_MAP__?: {
    style: {
      tileManagers: Record<string, { getIds: () => string[]; getTileByID: (id: string) => TileWithData }>
      getGlyphs: (mapId: string | number, params: { source: string; tileID: { key: string } }) => Promise<unknown>
    }
    refreshTiles: (id: string) => void
    getSource: (id: string) => ({
      actor: { sendAsync: (message: WorkerMessage, ...rest: unknown[]) => Promise<unknown> }
      fire: (type: string, event: { error: Error }) => void
    }) | undefined
    querySourceFeatures: (id: string) => Array<{ properties: Record<string, unknown> }>
    queryRenderedFeatures: (options: { layers: string[] }) => Array<{ properties: Record<string, unknown> }>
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

/** Check the visible marker and label after the map has rendered. */
async function visiblePosition(page: Page, expected: string) {
  await expect.poll(() => page.evaluate(() => {
    const map = (window as HarnessWindow).__SARTRACKER_MAP__!
    return ['tracking-devices-circle', 'tracking-devices-label'].map((layer) =>
      [...new Set(map.queryRenderedFeatures({ layers: [layer] }).map((f) => f.properties.sourcePositionId))],
    )
  })).toEqual([[expected], [expected]])
}

/** Start a live mission with a single labelled position in view. */
async function openTrackedMap(page: Page) {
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
  await expect(page.getByTestId('ws-alarm')).toHaveCount(0)
}

test('a refresh during label layout cannot strand the map warning [DON-391]', async ({ page }) => {
  await openTrackedMap(page)
  // Hold a real worker parse at its font dependency. Let the same tile
  // start parsing again before answering. Both glyph requests are served.
  await page.evaluate(async () => {
    const map = (window as HarnessWindow).__SARTRACKER_MAP__!
    const style = map.style
    const original = style.getGlyphs
    let release!: () => void
    const overlap = new Promise<void>((resolve) => { release = resolve })
    let key: string | undefined
    style.getGlyphs = async (id, params) => {
      if (params.source === 'tracking') {
        if (key === undefined) {
          key = params.tileID.key
          map.refreshTiles('tracking')
          await overlap
        } else if (params.tileID.key === key) {
          release()
        }
      }
      return original.call(style, id, params)
    }
    map.refreshTiles('tracking')
    await overlap
    style.getGlyphs = original
    map.getSource('tracking')!.fire('error', { error: new Error('controlled tracking failure') })
  })
  const alarm = page.getByTestId('ws-alarm')
  await expect(alarm).toContainText('MAP NOT UPDATING')
  await injectFix(page, 1)
  await expect.poll(() => drawnPositionIds(page)).toEqual(['alpha-1'])
  await expect(alarm).toHaveCount(0)
  await visiblePosition(page, 'alpha-1')
  await page.evaluate(() => (window as HarnessWindow).__SARTRACKER_MAP__!.jumpTo({ center: [-9, 52], zoom: 12 }))
  await expect.poll(() => drawnPositionIds(page)).toEqual([])
  await page.evaluate(() => (window as HarnessWindow).__SARTRACKER_MAP__!.jumpTo({ center: [-9.7, 52.1], zoom: 12 }))
  await expect.poll(() => drawnPositionIds(page)).toEqual(['alpha-1'])
  await visiblePosition(page, 'alpha-1')
  await expect(alarm).toHaveCount(0)
})

/**
 * DON-357: when MapLibre's worker rejects a tracking update, the map keeps the
 * old positions and only the source fires an error. The rejection is injected
 * at the worker boundary (the source's actor), so MapLibre's own dispatch,
 * events and tile reloads run as in the field. The operator must see the
 * alarm; it must stay while the data or the tiles fail; and it must clear only
 * once the newest position is actually drawn, including after a tile errored,
 * which MapLibre's normal reload skips.
 */
for (const order of ['older answers first', 'newer answers first'] as const) {
test(`a rejected tracking map update raises the alarm until the newest position is drawn, ${order} [DON-357, DON-390]`, async ({ page }) => {
  await openTrackedMap(page)
  const alarm = page.getByTestId('ws-alarm')
  await expect(alarm).toHaveCount(0)

  // Patch the worker boundary: the actor that carries data and tile requests.
  // Tile requests can be rejected, or sent on to the worker (which builds the
  // tile from the data it holds then) with the answer held back until released.
  await page.evaluate(() => {
    const source = (window as HarnessWindow).__SARTRACKER_MAP__?.getSource('tracking')
    if (source === undefined) throw new Error('No tracking source')
    const control: WorkerControl = {
      rejectData: true, rejectTiles: false, holdTiles: false, rejectedTiles: 0, lastSentFix: 'alpha-0',
      held: [], inflight: 0, arrived: {}, applied: {},
    }
    ;(window as HarnessWindow).__DON357_WORKER__ = control
    // Record an answer as drawn only when MapLibre applies it to its tile. A
    // tile applies its answers in the order they reach it; an aborted tile
    // applies none and is dropped.
    const tiles = (window as HarnessWindow).__SARTRACKER_MAP__!.style.tileManagers.tracking!
    const tileProto = Object.getPrototypeOf(tiles.getTileByID(tiles.getIds()[0]!)) as TileWithData
    const loadVectorData = tileProto.loadVectorData
    tileProto.loadVectorData = function (this: TileWithData, ...args: unknown[]) {
      const label = control.arrived[String(this.uid)]?.shift()
      if (label !== undefined) control.applied[String(this.uid)] = label
      return loadVectorData.apply(this, args)
    }
    const actor = source.actor
    const send = actor.sendAsync.bind(actor)
    actor.sendAsync = (message, ...rest) => {
      // The actor is shared with other sources: touch only tracking messages.
      if (message.data?.source !== 'tracking') return send(message, ...rest)
      if (message.type === 'LD') {
        if (control.rejectData) return Promise.reject(new Error('worker rejected the update'))
        const sent = JSON.stringify(message.data)
        const fixes = sent.match(/alpha-\d+/g) ?? []
        control.lastSentFix = fixes.sort((a, b) => Number(a.slice(6)) - Number(b.slice(6))).at(-1) ?? control.lastSentFix
        return send(message, ...rest)
      }
      const tileRequest = message.type === 'LT' || message.type === 'RT'
      if (control.rejectTiles && tileRequest) {
        control.rejectedTiles += 1
        return Promise.reject(new Error('worker could not build the tile'))
      }
      if (!tileRequest) return send(message, ...rest)
      // The worker handles messages in order, so this tile is built from the
      // data of every update sent before it.
      const builtFrom = control.lastSentFix
      const uid = String(message.data?.uid)
      control.inflight += 1
      let done = false
      const finish = () => {
        if (done) return
        done = true
        control.inflight -= 1
      }
      // MapLibre never settles an aborted request.
      const abort = rest[0] as AbortController | undefined
      abort?.signal.addEventListener('abort', finish)
      const answer = send(message, ...rest)
      const arrive = (result: unknown) => {
        ;(control.arrived[uid] ??= []).push(builtFrom)
        finish()
        return result
      }
      const fail = (error: unknown) => {
        finish()
        throw error
      }
      if (!control.holdTiles) return answer.then(arrive, fail)
      return new Promise((resolve, reject) => {
        control.held.push({ builtFrom, uid: Number(uid), release: () => { answer.then(arrive, fail).then(resolve, reject) } })
      })
    }
  })
  const rejectedTiles = () => page.evaluate(() => (window as HarnessWindow).__DON357_WORKER__!.rejectedTiles)
  /** For each tile in view, the fix its last applied answer was built from. */
  const drawnFrom = () => page.evaluate(() => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    const tiles = (window as HarnessWindow).__SARTRACKER_MAP__!.style.tileManagers.tracking!
    return [...new Set(tiles.getIds()
      .map((id) => control.applied[String(tiles.getTileByID(id).uid)] ?? 'none'))]
  })
  /**
   * Waits until every tile request still out is a held one, over several
   * frames, so any reload the app queues on the last answer has been sent
   * and answered too.
   */
  const quiet = () => page.evaluate(async () => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
    let steady = 0
    for (let i = 0; i < 300 && steady < 5; i += 1) {
      await frame()
      steady = control.inflight === control.held.length ? steady + 1 : 0
    }
    return steady >= 5
  })
  /** How many held answers were built from this fix, for tiles still in view. */
  const heldTiles = (fix: string) => page.evaluate((builtFrom) => {
    const tiles = (window as HarnessWindow).__SARTRACKER_MAP__!.style.tileManagers.tracking!
    const inView = new Set(tiles.getIds().map((id) => tiles.getTileByID(id).uid))
    return (window as HarnessWindow).__DON357_WORKER__!.held
      .filter((tile) => tile.builtFrom === builtFrom && inView.has(tile.uid)).length
  }, fix)
  /**
   * Lets the held answers built from this fix land, and stops holding new
   * requests, so later answers land as they come. Answers built from other
   * fixes stay held unless `all`.
   */
  const release = (fix: string, all: boolean) => page.evaluate(({ builtFrom, everything }) => {
    const control = (window as HarnessWindow).__DON357_WORKER__!
    control.holdTiles = false
    const chosen = control.held.filter((tile) => everything || tile.builtFrom === builtFrom)
    control.held = control.held.filter((tile) => !chosen.includes(tile))
    for (const tile of chosen) tile.release()
  }, { builtFrom: fix, everything: all })

  // 1. The worker rejects the update: the map still holds the old position.
  await injectFix(page, 1)
  await expect(alarm).toContainText('MAP NOT UPDATING')
  await expect(alarm).toContainText('out of date')
  await expect(page.getByTestId('ws-tracking-headline')).toHaveAttribute('data-condition', 'map')
  expect(await drawnPositionIds(page)).toEqual(['alpha-0'])

  // From here, record what the map holds, and whether every held tile answer
  // had been released, at the moment the alarm clears.
  // `querySourceFeatures` is not used here: a tile rebuilt from data the
  // worker already holds keeps the query data of its previous answer.
  const atClear = page.evaluate(() => new Promise<{ latest: string | undefined; drawn: string[]; released: boolean }>((resolve) => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('[data-testid="ws-alarm"]') !== null) return
      observer.disconnect()
      const control = (window as HarnessWindow).__DON357_WORKER__!
      const tiles = (window as HarnessWindow).__SARTRACKER_MAP__!.style.tileManagers.tracking!
      resolve({
        latest: (window as HarnessWindow).__DON357_LATEST__,
        drawn: [...new Set(tiles.getIds()
          .map((id) => control.applied[String(tiles.getTileByID(id).uid)] ?? 'none'))],
        released: !control.rejectTiles && !control.holdTiles && control.held.length === 0 && control.inflight === 0,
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
  await expect.poll(() => heldTiles('alpha-2'), { timeout: 10_000 }).toBeGreaterThan(0)
  // A newer fix arrives and is applied; its tiles are built and held too.
  await injectFix(page, 3)
  await expect.poll(() => heldTiles('alpha-3'), { timeout: 10_000 }).toBeGreaterThan(0)

  if (order === 'older answers first') {
    // 4. The older answers land first: the tiles read loaded but draw
    //    alpha-2, which the app has replaced. The alarm must stay [DON-390].
    await release('alpha-2', false)
    await expect.poll(drawnFrom, { timeout: 10_000 }).toContain('alpha-2')
    await expect(alarm).toContainText('MAP NOT UPDATING')
    // 5. The newer answers land.
    await release('alpha-3', true)
  } else {
    // 4. The newer answers land first and alpha-3 is drawn, and any further
    //    tile answers land as they come, but older answers are still out and
    //    would overwrite it. The alarm must stay [DON-390].
    await release('alpha-3', false)
    await expect.poll(drawnFrom, { timeout: 10_000 }).toContain('alpha-3')
    // Everything but the held older answers has landed, including any
    // reload the app sent on the way.
    expect(await quiet()).toBe(true)
    await expect(alarm).toContainText('MAP NOT UPDATING')
    // 5. The older answers land and overwrite it with alpha-2.
    await release('alpha-2', true)
  }

  // The alarm clears only once every answer is in and alpha-3, the newest
  // fix the app holds, is what the map draws.
  await expect(alarm).toHaveCount(0)
  const cleared = await atClear
  expect(cleared.released).toBe(true)
  expect(cleared.latest).toBe('alpha-3')
  expect(cleared.drawn).toEqual(['alpha-3'])
  expect(await drawnPositionIds(page)).toEqual(['alpha-3'])
  await visiblePosition(page, 'alpha-3')
})
}
