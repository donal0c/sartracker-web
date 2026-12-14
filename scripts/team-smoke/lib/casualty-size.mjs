import { PNG } from 'pngjs'
import { clickMap } from '../checks/team-mission.mjs'
import { NotTested, ProductFailure, expectProduct } from './results.mjs'

/** Count red star pixels inside the white disc, away from labels and the basemap. */
export function redStarPixels(png) {
  const { data, width, height } = PNG.sync.read(png)
  if (width !== 32 || height !== 32) return 0
  // The upper corners are white disc, the horizontal points and centre red.
  // Reject a solid obstruction, a red trail or a shifted sample as unreadable.
  const red = i => data[i] > 180 && data[i + 1] < 60 && data[i + 2] < 60 && data[i + 3] > 200
  for (const x of [4, 27]) {
    const top = 4 * (width + x)
    if (Math.min(data[top], data[top + 1], data[top + 2], data[top + 3]) < 200) return 0
    if (![10, 11, 12].some(y => red(4 * (y * width + x)))) return 0
  }
  if (!red(4 * (16 * width + 16))) return 0
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (red(i)) count++
  }
  return count
}

/** Sample a 32px square centred on the saved point in CSS pixels, even on Retina. */
export async function readStar(page, position) {
  const box = await page.locator('.maplibregl-canvas').first().boundingBox()
  if (!box) throw new Error('Cannot locate the map for the casualty size check.')
  return redStarPixels(await page.screenshot({
    scale: 'css',
    clip: { x: box.x + position.x - 16, y: box.y + position.y - 16, width: 32, height: 32 },
  }))
}

/** Reopen the same synthetic marker and require a visibly larger star after save. */
export async function enlargeCasualty(page, position, name) {
  const before = await readStar(page, position)
  if (before < 200) throw new NotTested('Could not measure the casualty star before editing.')
  await clickMap(page, position)
  const input = page.getByTestId('marker-name-input')
  if (await input.inputValue({ timeout: 10_000 }) !== name) throw new NotTested('Did not reopen the same casualty.')
  await page.getByTestId('marker-label-size-input').fill('28')
  await page.getByTestId('marker-save-btn').click()
  await page.getByTestId('marker-dialog').waitFor({ state: 'hidden', timeout: 10_000 })
  const deadline = Date.now() + 5000
  let after
  do {
    await new Promise(resolve => setTimeout(resolve, 200))
    after = await readStar(page, position)
  } while (after < before * 1.2 && Date.now() < deadline)
  if (after < 200) throw new NotTested('Could not measure the casualty star after editing.')
  expectProduct(after >= before * 1.2, `Casualty star did not enlarge (red pixels ${before} to ${after}, DON-404).`)
  return { before, after }
}

/** Run on the disposable team profile. An unreadable star must not skip the roster or map checks. */
export async function checkCasualtySize(app, placeCasualty, { findings, notTested, notes }) {
  const position = { x: 700, y: 420 }
  const name = 'Casualty Location'
  let placed = false
  let measurement
  try {
    await placeCasualty(app.page, { name, ...position })
    placed = true
    await app.shot('casualty-default')
    measurement = await enlargeCasualty(app.page, position, name)
    await app.shot('casualty-enlarged')
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error)
    if (error instanceof ProductFailure) findings.push(reason)
    else notTested.push(reason)
    const dialog = app.page.getByTestId('marker-dialog')
    if (await dialog.isVisible()) {
      await app.page.getByTestId('marker-close-btn').click({ timeout: 5000 })
      const discard = app.page.getByTestId('marker-discard-confirm-btn')
      if (await discard.isVisible()) await discard.click({ timeout: 5000 })
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    }
  }
  // The original storage check is independent of the screenshot comparison.
  if (!placed) return
  try {
    const sizes = await app.page.evaluate(async () => {
      const store = window.sartrackerElectron.missionStore
      const mission = await store.getActiveMission()
      return (await store.listMarkers(mission.id)).filter(marker => marker.type === 'casualty').map(marker => marker.label_size)
    })
    if (sizes.length !== 1) findings.push('expected one saved casualty')
    else if (measurement && sizes[0] !== 28) findings.push('expected saved casualty size 28')
    else if (measurement) notes.push(`casualty star enlarged (${measurement.before} to ${measurement.after} red pixels), size 28 saved`)
  } catch (error) {
    notTested.push(`Casualty store read: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`)
  }
}
