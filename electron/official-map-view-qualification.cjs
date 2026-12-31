const { createFootprintReader, projectBounds } = require('./discovery-footprint.cjs')
const { readDiscoveryTile, finestDiscoveryLevel } = require('./discovery-zoom.cjs')
const MAP_IDS = new Set(['official_discovery_topo', 'official_premium_basemap',
  'official_aerial_imagery', 'official_high_resolution_imagery'])
const LATITUDE_LIMIT = 85.05112878
const MAX_VIEW_TILES = 4096

/** Checks every required local tile; online fallback and no-coverage images cannot qualify. */
async function qualifyOfficialMapView(input, options) {
  const range = readViewTileRange(input)
  if (input.mapId === 'official_discovery_topo') return qualifyDiscovery(input, options)
  const packages = options.packages.filter(mapPackage =>
    mapPackage.mapId === input.mapId && mapPackage.status === 'ready' &&
    mapPackage.attestation?.version === 1 &&
    input.zoom >= mapPackage.minZoom && input.zoom <= mapPackage.maxZoom)
  const totalTiles = (range.east - range.west + 1) * (range.south - range.north + 1)
  let usableTiles = 0
  let changed = packages.some(mapPackage => !options.isCurrent(mapPackage))
  for (let x = range.west; !changed && x <= range.east; x += 1) {
    for (let y = range.north; y <= range.south; y += 1) {
      options.signal?.throwIfAborted()
      for (const mapPackage of packages) {
        const result = await options.readTile(mapPackage, {mapId: input.mapId, z: input.zoom, x, y})
        if (result.status === 'hit') {
          usableTiles += 1
          break
        }
      }
      await new Promise(resolve => setImmediate(resolve))
    }
  }
  changed ||= packages.some(mapPackage => !options.isCurrent(mapPackage))
  const status = changed ? 'error' : usableTiles === totalTiles ? 'complete' : usableTiles > 0 ? 'partial' : 'missing'
  return {
    mapId: input.mapId,
    bounds: {...input.bounds},
    zoom: input.zoom,
    status,
    totalTiles,
    usableTiles: changed ? 0 : usableTiles,
    checkedAt: (options.now?.() ?? new Date()).toISOString(),
    packageIdentities: packages.map(mapPackage => ({id: mapPackage.id, sha256: mapPackage.attestation.sha256})),
    message: changed ? 'Offline package changed during the check. Check View again.' :
      status === 'complete' ? 'Every required local tile is readable and usable for this view and tile zoom.' :
        'Required local tiles are missing or unusable. Keep an alternative map available.',
  }
}

/** Check the displayed imagery and the finest local footprint, without substituting a network response. */
async function qualifyDiscovery(input, options) {
  const packages = options.packages.filter(pack => pack.mapId === input.mapId && pack.status === 'ready')
  if (packages.some(pack => pack.attestation?.version !== 1 || !Number.isInteger(pack.minZoom) ||
      !Number.isInteger(pack.maxZoom) || pack.minZoom < 0 || pack.minZoom > pack.maxZoom || pack.maxZoom > 30)) {
    throw new Error('Validate the Discovery package in Settings before checking this view.')
  }
  const finest = packages.length ? finestDiscoveryLevel(packages) : input.zoom
  const sourceZoom = Math.min(input.zoom, finest)
  const reader = createFootprintReader(options.decodeBitmap, options.signal)
  const current = () => packages.every(options.isCurrent)
  let changed = !current()
  /** Count fully covered tile intersections, keeping ambiguous pixels separate from absent pixels. */
  async function checkLevel(zoom) {
    const range = readViewTileRange({ ...input, zoom })
    const result = { total: tileCount(range), covered: 0, visible: false, uncertain: false, lower: false,
      missing: false, transparent: false }
    let supportedEdges = 0
    let detailedArea = 0, edgeArea = 0
    if (!packages.length) return result
    for (let x = range.west; !changed && x <= range.east; x++) {
      for (let y = range.north; !changed && y <= range.south; y++) {
        options.signal?.throwIfAborted()
        const tile = { mapId: input.mapId, z: zoom, x, y }
        const row = await readDiscoveryTile(packages, tile, options.readTile)
        options.signal?.throwIfAborted()
        if (row.status === 'package_error') throw new Error('Cannot read the Discovery package. Check it in Settings.')
        if (row.status === 'hit') {
          // Clip to this requested region even for a lower-level fallback shared by neighbouring tiles.
          const { status: footprint, area } = await reader.check(row.bytes, input.bounds, row.source, tile)
          options.signal?.throwIfAborted()
          result.visible ||= footprint !== 'missing'
          result.missing ||= footprint === 'missing'
          result.transparent ||= footprint === 'partial'
          result.uncertain ||= footprint === 'uncertain'
          result.lower ||= row.source.z < zoom
          if (footprint === 'complete' && row.source.z === zoom) {
            result.covered++
            detailedArea += area
          }
          if (footprint === 'supported-edge' && row.source.z === zoom) {
            supportedEdges++
            edgeArea += area
          }
        } else result.missing = true
        await new Promise(resolve => setImmediate(resolve))
        changed ||= !current()
      }
    }
    // At each level, verified intersections with visible detail must cover
    // at least as much area as all inferred edges combined.
    if (detailedArea >= edgeArea) result.covered += supportedEdges
    else if (supportedEdges > 0) result.uncertain = true
    return result
  }
  try {
    const view = await checkLevel(sourceZoom)
    const overview = sourceZoom < finest
    const tooWide = overview && tileCount(tileRange(input.bounds, finest)) > MAX_VIEW_TILES
    const detail = overview && view.visible && !tooWide && !changed ? await checkLevel(finest) : null
    const incompleteDetail = tooWide || (detail && detail.covered !== detail.total)
    const usableTiles = changed ? 0 : view.covered
    const status = changed ? 'error' : !incompleteDetail && usableTiles === view.total ? 'complete'
      : view.visible || detail?.visible ? 'partial' : 'missing'
    const notes = []
    if (changed) notes.push('Offline package changed during the check. Check View again.')
    else {
      if (sourceZoom < input.zoom && view.visible) notes.push(view.lower ? 'Enlarged. No extra detail.' : `Enlarged from z${sourceZoom}. No extra detail.`)
      if (overview) notes.push(`Overview at z${sourceZoom}.`)
      if (tooWide) notes.push(`Too wide to check z${finest}. Zoom in and check again.`)
      if (detail) notes.push(`${detail.covered}/${detail.total} local tiles verified at z${finest}.`)
      if (view.lower || detail?.lower) notes.push('Some areas have only lower resolution maps.')
      if (status === 'partial' && (view.missing || detail?.missing)) notes.push('Local map detail is missing in places.')
      if (view.transparent || detail?.transparent) notes.push('Some map areas are partly transparent.')
      if (view.uncertain || detail?.uncertain) notes.push('Solid areas cannot be verified.')
      if (status === 'complete') notes.push('Local images cover this view. Check paths and labels by eye.')
      else if (status === 'partial') notes.push('Offline coverage is incomplete or uncertain. Keep an alternative map available.')
      else notes.push('Required local tiles are missing or unusable. Keep an alternative map available.')
    }
    return {
      mapId: input.mapId, zoom: input.zoom, bounds: { ...input.bounds }, status, totalTiles: view.total, usableTiles,
      ...(input.zoom !== sourceZoom ? { sourceZoom } : {}),
      checkedAt: (options.now?.() ?? new Date()).toISOString(),
      packageIdentities: packages.map(pack => ({ id: pack.id, sha256: pack.attestation.sha256 })),
      message: notes.join(' '),
    }
  } finally {
    await reader.close()
  }
}

/** Validates bounded geographic input before allocating or reading tiles. */
function readViewTileRange(input) {
  if (!MAP_IDS.has(input?.mapId) || !Number.isInteger(input?.zoom) || input.zoom < 0 || input.zoom > 19) {
    throw new Error('Official map view or tile zoom is invalid.')
  }
  const bounds = input.bounds
  if (!bounds || !['west', 'south', 'east', 'north'].every(key => Number.isFinite(bounds[key])) ||
      bounds.west < -180 || bounds.east > 180 || bounds.west >= bounds.east ||
      bounds.south < -LATITUDE_LIMIT || bounds.north > LATITUDE_LIMIT || bounds.south >= bounds.north) {
    throw new Error('Official map view bounds are invalid or cross the date line.')
  }
  const range = tileRange(bounds, input.zoom)
  if (range.east < range.west || range.south < range.north) throw new Error('Official map view is too small to check.')
  if (tileCount(range) > MAX_VIEW_TILES) {
    throw new Error('Official map view is too large to check. Zoom in and check a smaller area.')
  }
  return range
}

/** Include tiles with positive intersection, excluding shared east and south edges. */
function tileRange(bounds, zoom) {
  const view = projectBounds(bounds, zoom)
  const clamp = index => Math.max(0, Math.min(2 ** zoom - 1, index))
  return { west: clamp(Math.floor(view.west)), east: clamp(Math.ceil(view.east) - 1),
    north: clamp(Math.floor(view.north)), south: clamp(Math.ceil(view.south) - 1) }
}

/** Count before reading so a broad overview cannot schedule an unbounded detailed scan. */
function tileCount(range) {
  return (range.east - range.west + 1) * (range.south - range.north + 1)
}

module.exports = {qualifyOfficialMapView, readViewTileRange}
