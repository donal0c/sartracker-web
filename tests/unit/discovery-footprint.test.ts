import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { qualifyOfficialMapView } = require('../../electron/official-map-view-qualification.cjs')
const mapId = 'official_discovery_topo'
const pack = { id: 'one', mapId, status: 'ready', minZoom: 0, maxZoom: 2,
  attestation: { version: 1, sha256: 'a'.repeat(64) } }
const bounds = { west: 5, east: 25, north: -5, south: -20 }
const input = { mapId, zoom: 2, bounds }

// At z2 the south-east tile contributes only its top-left 12 × 12 pixels.
const corner = { ...input, bounds: { west: -20, north: 20, east: 4, south: -4 } }
const green = [60, 170, 80, 255]

/** Leave synthetic stripes outside the clip unless testing a blank tile. */
function artwork(width = 256, colour = green, side = 12 * width / 256) {
  const image = pixels(0, 255, width)
  for (let y = 0; y < side; y++) image.bitmap.fill(Buffer.from(colour), y * width * 4, (y * width + side) * 4)
  return image
}

/** Only the south-east tile at the specified level gets the supplied artwork. */
function clipped(image: ReturnType<typeof artwork>, level = 2) {
  const stripes = pixels(0)
  return { ...fixture(0),
    readTile: async (_pack: unknown, tile: {x: number; y: number; z: number}) => ({
      status: 'hit', bytes: tile.z === level && tile.x === tile.y && tile.x === 2 ** (level - 1) ? image : stripes,
    }),
    decodeBitmap: (bytes: typeof image) => bytes }
}

it.each([256, 512])('accepts a coloured corner of varied %i artwork at either checked level', async width => {
  for (const level of [1, 2]) {
    const result = await qualifyOfficialMapView({ ...corner, zoom: 1 }, clipped(artwork(width), level))
    expect(result).toMatchObject({ status: 'complete', usableTiles: 4, message: expect.stringContaining('4/4') })
  }
})

it('accepts a blue edge with repeated two-colour linework elsewhere on the tile', async () => {
  const image = artwork(256, [35, 155, 209, 255], 256)
  for (let i = 12; i < 256; i++) image.bitmap[(i * 256 + i) * 4] = 100
  expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({ status: 'complete' })
})

it.each([2, 6])('does not let a subpixel neighbour verify a flat view at z%i', async zoom => {
  const bounds = { west: 0, north: 0.001, east: 4, south: -4 }
  expect(await qualifyOfficialMapView({ ...corner, bounds, zoom }, clipped(artwork())))
    .toMatchObject({ status: 'partial', usableTiles: 0 })
})

it.each([256, 512])('ignores variation solely in the partial right column of a %i tile', async width => {
  // Exactly half the tile plus a fraction of a column, entirely within one tile.
  const bounds = { west: 0, north: 0, east: 45.001, south: -30 }
  const image = artwork(width, green, width / 2)
  expect(await qualifyOfficialMapView({ ...corner, bounds }, clipped(image)))
    .toMatchObject({ status: 'partial', usableTiles: 0 })
})

it.each(['two specks', 'thin L border'])('rejects apparent context from %s', async kind => {
  const image = artwork(256, green, 256)
  if (kind === 'two specks') {
    image.bitmap[(100 * 256 + 200) * 4] = 15
    image.bitmap[(200 * 256 + 100) * 4] = 15
  } else {
    for (let i = 0; i < 256; i++) {
      image.bitmap[(i * 256 + 255) * 4] = 15
      image.bitmap[(255 * 256 + i) * 4] = 15
    }
  }
  expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({ status: 'partial', usableTiles: 3 })
})

it.each(['vertical', 'horizontal', 'seam'])('excludes a two-pixel %s border as evidence inside or outside the view', async kind => {
  for (const visible of [false, true]) {
    const image = artwork(256, green, 256)
    for (let i = 1; i <= (kind === 'seam' ? 16 : 254); i++) {
      for (const edge of visible ? [0, 1] : [254, 255]) {
        if (kind === 'seam' && (edge === 0 || edge === 255)) continue
        image.bitmap[(kind === 'horizontal' ? edge * 256 + i : i * 256 + edge) * 4] = 15
      }
    }
    const view = visible ? viewport(0, 0, 120, 120) : corner
    expect(await qualifyOfficialMapView(view, clipped(image))).toMatchObject({
      status: 'partial', usableTiles: visible ? 0 : 3,
    })
  }
})

it.each(['horizontal', 'vertical'])('recognises a %s road across a two-colour tile', async direction => {
  const image = artwork(256, green, 256)
  for (let i = 0; i < 256; i++) {
    for (let j = 30; j < 33; j++) image.bitmap[(direction === 'horizontal' ? j * 256 + i : i * 256 + j) * 4] = 15
  }
  expect(await qualifyOfficialMapView(input, clipped(image))).toMatchObject({ status: 'complete' })
})

/** Repeated black lines across white paper, with no broad white gaps. */
function land(period = 8) {
  const bitmap = Buffer.alloc(256 * 256 * 4, 255)
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const i = (y * 256 + x) * 4
      if ((x + y) % period === 0) bitmap.fill(0, i, i + 3)
    }
  }
  return { bitmap, width: 256 }
}

it.each([0.5, 1.5, 2.5])('accepts a varied neutral %f pixel edge only beside substantial detail', async span => {
  const options = { ...fixture(0), decodeBitmap: () => land() }
  for (const view of [viewport(span, 0, 120, 120), viewport(0, span, 120, 120)]) {
    expect(await qualifyOfficialMapView(view, options)).toMatchObject({ status: 'complete', usableTiles: 2 })
  }
  expect(await qualifyOfficialMapView(viewport(0, 0, span, 120), options))
    .toMatchObject({ status: 'partial', usableTiles: 0 })
})

it('allows a varied 3 by 3 paper corner only with independent detail', async () => {
  const options = { ...fixture(0), decodeBitmap: () => land(2) }
  expect(await qualifyOfficialMapView(viewport(120, 120, 2.5, 2.5), options)).toMatchObject({ status: 'complete' })
  expect(await qualifyOfficialMapView(viewport(0, 0, 2.5, 2.5), options)).toMatchObject({ status: 'partial' })
})

it('charges the whole neutral strip against the visible detail area at both densities', async () => {
  for (const width of [256, 512]) {
    const bitmap = Buffer.alloc(width * width * 4, 255)
    for (let i = 0; i < width * width; i += 2) bitmap.fill(0, i * 4, i * 4 + 3)
    const options = { ...fixture(0), decodeBitmap: () => ({ bitmap, width }) }
    // Thin horizontal strip spans three standard rows. Only two standard
    // rows below the seam are fully visible beyond the excluded border.
    const result = await qualifyOfficialMapView(viewport(0, 2.5, 120, 4.25), options)
    expect(result).toMatchObject({ status: 'partial', usableTiles: 1 })
    expect(await qualifyOfficialMapView(viewport(0, 2.5, 120, 12), options))
      .toMatchObject({ status: 'complete', usableTiles: 2 })
  }
})

it('rejects a solid neutral strip and an isolated seam on otherwise detailed paper', async () => {
  const image = land()
  for (let y = 0; y < 256; y++) image.bitmap.fill(255, y * 256 * 4, (y * 256 + 3) * 4)
  for (const seam of [false, true]) {
    if (seam) for (let y = 0; y < 256; y++) image.bitmap.fill(0, y * 256 * 4, y * 256 * 4 + 3)
    expect(await qualifyOfficialMapView(viewport(120, 0, 2.5, 120), clipped(image)))
      .toMatchObject({ status: 'partial', usableTiles: 1 })
  }
})

it('does not count a perpendicular two-pixel border as linework across a blank strip', async () => {
  const image = land()
  for (let y = 0; y < 256; y++) {
    const start = y * 256 * 4
    image.bitmap.fill(255, start, start + 12)
    if (y < 2) for (let i = start; i < start + 12; i += 4) image.bitmap.fill(0, i, i + 3)
  }
  expect(await qualifyOfficialMapView(viewport(120, 0, 2.5, 120), clipped(image)))
    .toMatchObject({ status: 'partial', usableTiles: 1 })
})

it('cannot use two visible specks as the only detail in a large flat view', async () => {
  const image = artwork(256, green, 256)
  image.bitmap[0] = 15
  image.bitmap[(60 * 256 + 70) * 4] = 15
  const bounds = { west: 0, north: 0, east: 45, south: -30 }
  expect(await qualifyOfficialMapView({ ...corner, bounds }, clipped(image))).toMatchObject({ status: 'partial' })
})

it('cannot use a visible tile border as the only detail', async () => {
  const image = artwork(256, green, 256)
  for (let i = 0; i < 256; i++) image.bitmap[i * 256 * 4] = 15
  const bounds = { west: 0, north: 0, east: 45, south: -30 }
  expect(await qualifyOfficialMapView({ ...corner, bounds }, clipped(image))).toMatchObject({ status: 'partial' })
})

it.each([[255,255,254], [0,0,1], [128,128,127], [252,251,248], [233,231,224]])(
  'withholds neutral fills including tinted paper (%i,%i,%i)', async (r, g, b) => {
    expect(await qualifyOfficialMapView(corner, clipped(artwork(256, [r,g,b,255]))))
      .toMatchObject({ status: 'partial', usableTiles: 3 })
  })

it('cannot infer the colour of a neutral clip from one coloured pixel', async () => {
  const image = artwork(256, [240,240,240,255])
  image.bitmap[0] = 50
  image.bitmap[257 * 4] = 50
  expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({ status: 'partial', usableTiles: 3 })
})

it('checks the whole half-pixel fringe even if its first sample is coloured', async () => {
  const image = artwork()
  for (let y = 0; y < 32; y++) image.bitmap.set(y === 1 ? green : [252,251,248,255], (y * 256 + 255) * 4)
  const options = { ...clipped(image), readTile: async (_pack: unknown, tile: {x: number}) =>
    ({ status: 'hit', bytes: tile.x === 1 ? image : pixels(0) }) }
  expect(await qualifyOfficialMapView(viewport(0.5, 0, 50, 32), options))
    .toMatchObject({ status: 'partial', usableTiles: 1 })
})

it('does not count slight near-neutral noise as visible detail', async () => {
  const image = artwork(256, [252,251,248,255])
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x += 2) image.bitmap[(y * 256 + x) * 4]++
  }
  expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({ status: 'partial', usableTiles: 3 })
})

/** Synthetic z2 view across the origin, with a precise south-east intersection in source pixels. */
function viewport(west: number, north: number, east: number, south: number) {
  const latitude = (pixels: number) => Math.atan(Math.sinh(pixels * Math.PI / 512)) * 180 / Math.PI
  return { ...input, bounds: { west: -west * 90 / 256, east: east * 90 / 256,
    north: latitude(north), south: -latitude(south) } }
}

it('cannot certify nearly a whole flat tile even with stripes beyond the clip and detailed neighbours', async () => {
  expect(await qualifyOfficialMapView(viewport(200, 200, 249.5, 249.5), clipped(artwork(256, green, 250))))
    .toMatchObject({ status: 'partial', usableTiles: 3 })
})

it('does not promote a large flat corner from narrow strips of visible detail', async () => {
  expect(await qualifyOfficialMapView(viewport(6, 6, 149.5, 149.5), clipped(artwork(256, green, 150))))
    .toMatchObject({ status: 'partial', usableTiles: 3 })
})

it('keeps a 177 by 149 blue corner with repeated two-colour linework and substantial visible neighbours', async () => {
  const image = artwork(256, [120,175,215,255], 256)
  for (let i = 150; i < 255; i++) image.bitmap[(i * 256 + i) * 4] = 90
  expect(await qualifyOfficialMapView(viewport(180, 180, 176.5, 148.5), clipped(image)))
    .toMatchObject({ status: 'complete', usableTiles: 4 })
})

it.each([0, 5])('accepts a blue corner with %i visible pixels of repeated dark neutral linework', async visible => {
  const image = artwork(256, [120,175,215,255], 256)
  const ink = [40,40,40,255]
  for (let i = 150; i < 255; i++) image.bitmap.set(ink, (i * 256 + i) * 4)
  for (let i = 1; i <= visible; i++) image.bitmap.set(ink, (i * 256 + i) * 4)
  expect(await qualifyOfficialMapView(viewport(180, 180, 176.5, 148.5), clipped(image)))
    .toMatchObject({ status: 'complete', usableTiles: 4 })
})

it('allows a narrow coloured edge crossed by a neutral line beside substantial visible detail', async () => {
  const image = artwork()
  for (let y = 0; y < 32; y++) image.bitmap.set(y === 1 ? [40,40,40,255] : green, (y * 256 + 255) * 4)
  const options = { ...clipped(image), readTile: async (_pack: unknown, tile: {x: number}) =>
    ({ status: 'hit', bytes: tile.x === 1 ? image : pixels(0) }) }
  expect(await qualifyOfficialMapView(viewport(0.5, 0, 50, 32), options))
    .toMatchObject({ status: 'complete', usableTiles: 2 })
})

it.each([[4, 6], [6, 4], [24, 1], [1, 24]])(
  'counts a continuous %i by %i interior marking regardless of scan direction', async (across, down) => {
    const image = artwork(256, green, 256)
    for (let y = 100; y < 100 + down; y++) {
      for (let x = 100; x < 100 + across; x++) image.bitmap.set([40,40,40,255], (y * 256 + x) * 4)
    }
    expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({ status: 'complete' })
  })

it('does not let a coloured border and fractional fringe outvote a neutral interior', async () => {
  const image = artwork()
  // Of the 3 × 3 touched pixels, only the centre is fully visible and off the tile border.
  image.bitmap.set([248,248,248,255], (256 + 1) * 4)
  expect(await qualifyOfficialMapView(viewport(64, 64, 2.5, 2.5), clipped(image)))
    .toMatchObject({ status: 'partial', usableTiles: 3 })
})

it('withholds a coloured edge supported by only three isolated specks', async () => {
  const image = artwork(256, green, 256)
  for (const i of [60, 125, 190]) image.bitmap[(i * 256 + i) * 4] = 61
  expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({ status: 'partial', usableTiles: 3 })
})

it('keeps wholly flat views uncertain even with artwork beyond every edge', async () => {
  const east = artwork()
  const west = artwork()
  for (let y = 0; y < 12; y++) west.bitmap.fill(Buffer.from(green), (y * 256 + 244) * 4, (y + 1) * 256 * 4)
  const options = { ...clipped(east),
    readTile: async (_pack: unknown, tile: {x: number}) => ({ status: 'hit', bytes: tile.x === 2 ? east : west }) }
  for (const longitude of [0, -4]) {
    const result = await qualifyOfficialMapView({ ...corner, bounds: { ...corner.bounds, west: longitude, north: 0 } }, options)
    expect(result).toMatchObject({ status: 'partial', usableTiles: 0 })
  }
})

it('rejects flat tiles, isolated specks, neutral clips and variation due only to transparency', async () => {
  const speck = artwork(256, green, 256)
  speck.bitmap[200] = 45
  const transparent = artwork(256, green, 256)
  transparent.bitmap.fill(0, 12 * 256 * 4)
  for (const image of [artwork(256, green, 256), speck, transparent,
    ...[0, 128, 255].map(value => artwork(256, [value, value, value, 255]))]) {
    expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({
      status: 'partial', usableTiles: 3, message: expect.stringContaining('Solid areas'),
    })
  }
})

it.each([0, 254])('keeps even one intersecting pixel at alpha %i unverified', async alpha => {
  const image = artwork()
  image.bitmap[(11 * 256 + 11) * 4 + 3] = alpha
  expect(await qualifyOfficialMapView(corner, clipped(image))).toMatchObject({
    status: 'partial', usableTiles: 3, message: expect.stringContaining('transparent'),
  })
})

it('cannot use a varied overview to verify a flat detail view', async () => {
  const options = clipped(artwork())
  const area = { ...corner.bounds, west: 0, north: 0 }
  const result = await qualifyOfficialMapView({ ...corner, bounds: area, zoom: 1 }, options)
  expect(result).toMatchObject({ status: 'partial', usableTiles: 1, message: expect.stringContaining('0/1') })
})

it('does not count a coloured corner supplied only by a lower resolution package', async () => {
  const options = clipped(artwork(), 1)
  options.packages.push({ ...pack, id: 'alternate', maxZoom: 1 })
  const readTile = async (source: unknown, tile: {x: number; y: number; z: number}) =>
    tile.z === 2 && tile.x === 2 && tile.y === 2 ? { status: 'miss' } : options.readTile(source, tile)
  expect(await qualifyOfficialMapView(corner, { ...options, readTile })).toMatchObject({
    status: 'partial', usableTiles: 3, message: expect.stringContaining('lower resolution'),
  })
})

it('cannot publish a clipped result after cancellation during the last decode', async () => {
  const image = artwork()
  const controller = new AbortController()
  const options = { ...clipped(image), signal: controller.signal, decodeBitmap: (bytes: typeof image) => {
    if (bytes.bitmap === image.bitmap) controller.abort(new Error('View changed'))
    return bytes
  } }
  await expect(qualifyOfficialMapView(corner, options)).rejects.toThrow('View changed')
})

it('checks the highest displayable level of a higher resolution pack', async () => {
  const options = { ...fixture(0), packages: [{ ...pack, maxZoom: 20 }] }
  const area = { west: 0.00001, east: 0.0005, north: -0.00001, south: -0.0005 }
  expect(await qualifyOfficialMapView({ ...input, zoom: 18, bounds: area }, options)).toMatchObject({
    status: 'complete', message: expect.stringContaining('z19'),
  })
})

it.each([null, -1, 3, 0.5])('does not trust an invalid minimum zoom %s', async minZoom => {
  const options = { ...fixture(0), packages: [{ ...pack, minZoom }] }
  await expect(qualifyOfficialMapView(input, options)).rejects.toThrow('Validate')
  expect(options.readTile).not.toHaveBeenCalled()
})

/** Synthetic native bitmap with a transparent or uncertain western strip. */
function pixels(edge: number, alpha = 0, width = 256) {
  const bitmap = Buffer.alloc(width * width * 4, 255)
  for (let i = 0; i < width * width; i++) {
    if (i % width < edge) bitmap[i * 4 + 3] = alpha
    else bitmap[i * 4] = i % 2
  }
  return { bitmap, width }
}

/** Exercise the real pixel scan after the injectable native decode boundary. */
function fixture(edge: number, alpha = 0, width = 256) {
  return { packages: [pack], isCurrent: () => true,
    readTile: vi.fn(async () => ({ status: 'hit', bytes: Buffer.of(2) })),
    decodeBitmap: () => pixels(edge, alpha, width) }
}

it.each([256, 512])('clips to the requested area on %i pixel images', async width => {
  expect(await qualifyOfficialMapView(input, fixture(width / 2, 0, width))).toMatchObject({ status: 'missing', usableTiles: 0 })
  expect(await qualifyOfficialMapView(input, fixture(width / 6, 0, width))).toMatchObject({ status: 'partial', usableTiles: 0 })
  expect(await qualifyOfficialMapView(input, fixture(1, 0, width))).toMatchObject({ status: 'complete', usableTiles: 1 })
})

it.each([0, 255])('applies equivalent %i fill thresholds to both supported tile sizes', async value => {
  for (const width of [256, 512]) {
    const threshold = (value === 255 ? 40 : 16) * width / 256
    for (const side of [threshold - 1, threshold]) {
      const options = fixture(0, 255, width)
      const image = pixels(0, 255, width)
      const start = 25 * width / 256
      for (let y = start; y < start + side; y++) {
        for (let x = start; x < start + side; x++) {
          const i = (y * width + x) * 4
          image.bitmap.fill(value, i, i + 3)
        }
      }
      options.decodeBitmap = () => image
      const result = await qualifyOfficialMapView(input, options)
      expect(result.status).toBe(side === threshold ? 'partial' : 'complete')
    }
  }
})

it.each([0, 255])('withholds certainty for a large flat patch of %i inside a varied opaque tile', async value => {
  const options = fixture(0)
  const image = pixels(0)
  for (let y = 28; y < 78; y++) {
    for (let x = 20; x < 70; x++) {
      const start = (y * 256 + x) * 4
      image.bitmap.fill(value, start, start + 3)
    }
  }
  options.decodeBitmap = () => image
  expect(await qualifyOfficialMapView(input, options)).toMatchObject({ status: 'partial', usableTiles: 0 })
})

it('does not certify translucent or solid white areas or call white missing', async () => {
  for (const alpha of [127, 255]) {
    expect(await qualifyOfficialMapView(input, fixture(256, alpha))).toMatchObject({ status: 'partial', usableTiles: 0 })
  }
})

it('checks the finest underlying detail even where an opaque overview masks a gap', async () => {
  const options = fixture(0)
  options.readTile.mockImplementation(async () => ({ status: 'miss', bytes: Buffer.alloc(0) }))
    .mockResolvedValueOnce({ status: 'hit', bytes: Buffer.of(1) })
  const result = await qualifyOfficialMapView({ ...input, zoom: 1 }, options)
  expect(result).toMatchObject({ status: 'partial', usableTiles: 1, message: expect.stringContaining('0/1') })
  expect(result.message).toContain('Local map detail is missing in places.')
})

it('keeps the requested zoom and checks the corresponding native pixels when enlarged', async () => {
  const options = fixture(0)
  expect(await qualifyOfficialMapView({ ...input, zoom: 3 }, options)).toMatchObject({ status: 'complete', sourceZoom: 2, zoom: 3 })
  expect(options.readTile).toHaveBeenCalledWith(pack, { mapId, z: 2, x: 2, y: 2 })
})

it('bounds work on a national overview and withholds certification', async () => {
  const options = { ...fixture(0), packages: [{ ...pack, maxZoom: 16 }] }
  expect(await qualifyOfficialMapView(input, options)).toMatchObject({ status: 'partial', usableTiles: 1, message: expect.stringContaining('Too wide') })
  expect(options.readTile).toHaveBeenCalledTimes(1)
})

it('checks all 4096 detail tiles at the limit and none beyond it', async () => {
  const image = pixels(0)
  const options = { ...fixture(0), packages: [{ ...pack, maxZoom: 7 }], decodeBitmap: () => image }
  const area = { west: 0, east: 179, north: 0, south: -85 }
  const overview = { ...input, zoom: 1, bounds: area }
  expect(await qualifyOfficialMapView(overview, options)).toMatchObject({
    status: 'complete', message: expect.stringContaining('4096/4096'),
  })
  expect(options.readTile).toHaveBeenCalledTimes(4097)
  options.readTile.mockClear()
  expect(await qualifyOfficialMapView({ ...overview, bounds: { ...area, west: -1 } }, options)).toMatchObject({
    status: 'partial', message: expect.stringContaining('Too wide'),
  })
  expect(options.readTile).toHaveBeenCalledTimes(2)
}, 30000)

it('does not count a lower-resolution fallback toward complete detail', async () => {
  const options = fixture(0)
  options.packages.push({ ...pack, id: 'alternate', maxZoom: 1 })
  options.readTile.mockResolvedValueOnce({ status: 'miss', bytes: Buffer.alloc(0) })
  const result = await qualifyOfficialMapView(input, options)
  expect(result).toMatchObject({ status: 'partial', usableTiles: 0, message: expect.stringContaining('lower resolution') })
})

it('rejects a failed pixel inspection without certifying an image', async () => {
  const options = fixture(0)
  options.decodeBitmap = () => ({ bitmap: Buffer.alloc(4), width: 256 })
  await expect(qualifyOfficialMapView(input, options)).rejects.toThrow('Cannot inspect')
})
