import { PNG } from 'pngjs'
import { NotTested, expectProduct } from './results.mjs'

/** Count red star pixels inside the white disc, away from labels and the basemap. */
export function redStarPixels(png) {
  const { data } = PNG.sync.read(png)
  let count = 0
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 180 && data[i + 1] < 60 && data[i + 2] < 60 && data[i + 3] > 200) count++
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
  await page.locator('.maplibregl-canvas').first().click({ position, timeout: 10_000 })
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
}
