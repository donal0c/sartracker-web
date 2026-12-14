// @vitest-environment node
import { PNG } from 'pngjs'
import { expect, it } from 'vitest'
import { redStarPixels } from '../../scripts/team-smoke/lib/casualty-size.mjs'

it('counts opaque red star pixels without the white disc, ring or transparent pixels [DON-404]', () => {
  const image = new PNG({ width: 4, height: 1 })
  image.data.set([255, 0, 0, 255, 255, 255, 255, 255, 17, 24, 39, 255, 255, 0, 0, 0])
  expect(redStarPixels(PNG.sync.write(image))).toBe(1)
})
