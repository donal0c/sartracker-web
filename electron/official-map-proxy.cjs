const fs = require('node:fs/promises')

const Database = require('better-sqlite3')
const { createMapCheckQueue } = require('./official-map-check-queue.cjs')
const { isPackageIdentityCurrent } = require('./official-map-package.cjs')
const { createDiscoveryPackageProof } = require('./discovery-package-proof.cjs')
const { decodeOfficialMapTile } = require('./official-map-tile-decoder.cjs')
const { qualifyOfficialMapView, readViewTileRange } = require('./official-map-view-qualification.cjs')
const { readDiscoveryTile, cropDiscoveryTile, finestDiscoveryLevel } = require('./discovery-zoom.cjs')

const OFFICIAL_MAP_TILE_PATTERN = /^\/?tile\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.png$/
const WEB_MERCATOR_HALF_WORLD_METRES = 20037508.342789244
const TILE_SIZE = 256
const MAX_DECODED_TILE_PROOFS = 256
// The missing-coverage image is generated from bounded RGBA pixels and tested by real decoders.
const { NO_COVERAGE_TILE_BASE64 } = require('./official-map-no-coverage.cjs')
const SOURCE_NAMES = {
  official_discovery_topo: 'discovery',
  official_premium_basemap: 'basemap_premium',
  official_aerial_imagery: 'ortho',
  official_high_resolution_imagery: 'National_High_Resolution_Imagery',
}

/**
 * Creates the Electron main-process proxy for licensed official map imagery.
 */
function createElectronOfficialMapProxy(options) {
  const mbtilesReaders = createMbtilesReaderCache(options)
  let cachedOfficialMaps = null
  let settingsLoaded = false
  let settingsLoadPromise = null
  let settingsGeneration = 0
  let mutationDepth = 0
  const proof = createDiscoveryPackageProof(options.userDataPath)
  const checks = createMapCheckQueue(async (input, signal, packageSignal) => {
    try {
      return await checkView(input, signal, packageSignal)
    } catch (error) {
      // Only a superseded view can leave its successful hash for a waiting view.
      if (!signal.aborted || packageSignal.aborted) proof.clear()
      throw error
    }
  })
  options.powerMonitor?.on('suspend', invalidateSettings)
  options.powerMonitor?.on('resume', invalidateSettings)
  let notificationPending = false
  const isCurrent = options.isPackageCurrent ?? (mapPackage =>
    isPackageIdentityCurrent(mapPackage.packagePath, mapPackage.attestation))
  const monitor = typeof options.onPackagesChanged === 'function' ? setInterval(() => {
    if (notificationPending) notifyPackagesChanged()
    if (cachedOfficialMaps?.packages?.some(mapPackage => mapPackage.status === 'ready' && !isCurrent(mapPackage))) {
      invalidateSettings()
    }
  }, 1000) : null
  monitor?.unref()
  const loadOfficialMaps = async () => {
    if (!settingsLoaded) {
      if (settingsLoadPromise === null) {
        const loadGeneration = settingsGeneration
        settingsLoadPromise = options
          .loadSettings()
          .then((settings) => {
            if (loadGeneration !== settingsGeneration) {
              return
            }
            cachedOfficialMaps = settings?.officialMaps ?? null
            const packages = Array.isArray(cachedOfficialMaps?.packages)
              ? cachedOfficialMaps.packages
              : []
            mbtilesReaders.synchronize(packages)
            settingsLoaded = true
          })
          .finally(() => {
            if (loadGeneration === settingsGeneration) {
              settingsLoadPromise = null
            }
          })
      }
      await settingsLoadPromise
    }

    return cachedOfficialMaps
  }

  /** Verify packages and every requested tile for this particular view. */
  async function checkView(input, signal, packageSignal) {
    const settings = await options.loadSettings()
    signal.throwIfAborted()
    const packages = settings?.officialMaps?.packages ?? []
    const matching = packages.filter(pack => pack.mapId === input.mapId && pack.status === 'ready')
    const verified = []
    if (!matching.length) proof.clear()
    for (const pack of matching) {
      verified.push(await proof.verify(pack, signal, packageSignal))
      signal.throwIfAborted()
    }
    mbtilesReaders.synchronize(packages)
    const result = await qualifyOfficialMapView(input, {
      packages,
      readTile: mbtilesReaders.readTile,
      decodeBitmap: options.decodeBitmap,
      isCurrent,
      signal,
    })
    signal.throwIfAborted()
    if (!matching.every((pack, index) => proof.current(pack, verified[index]))) {
      proof.clear()
      throw new Error('Official map package changed during the check. Check View again.')
    }
    cachedOfficialMaps = settings.officialMaps
    settingsLoaded = true
    return result
  }

  return {
    fetchOfficialMapTile: async (url) => {
      if (mutationDepth > 0) throw new Error('Official map packages are being updated. Wait for the update to finish.')
      const generation = settingsGeneration
      const result = await fetchOfficialMapTile(options, url, mbtilesReaders, loadOfficialMaps)
      if (generation !== settingsGeneration) throw new Error('Official map package changed during the tile request. Retry the view.')
      return result
    },
    checkOfficialMapView: async (input) => {
      readViewTileRange(input)
      if (mutationDepth > 0) throw new Error('Official map packages are being updated. Check View when the update finishes.')
      return checks.submit(input)
    },
    invalidateSettings,
    withPackageMutation: async (operation) => {
      mutationDepth += 1
      try {
        invalidateSettings()
        return await operation()
      } finally {
        mutationDepth -= 1
        invalidateSettings()
      }
    },
    close: () => {
      if (monitor !== null) clearInterval(monitor)
      options.powerMonitor?.off('suspend', invalidateSettings)
      options.powerMonitor?.off('resume', invalidateSettings)
      proof.clear()
      checks.invalidate()
      settingsGeneration += 1
      cachedOfficialMaps = null
      settingsLoaded = false
      settingsLoadPromise = null
      notificationPending = false
      mbtilesReaders.closeAll()
    },
  }

  /** Withdraws cached readers and notifies the renderer to discard its tiles and readiness proof. */
  function invalidateSettings() {
    proof.clear()
    checks.invalidate()
    settingsGeneration += 1
    cachedOfficialMaps = null
    settingsLoaded = false
    settingsLoadPromise = null
    mbtilesReaders.closeAll()
    notifyPackagesChanged()
  }

  /** Retries transient renderer delivery failures without misreporting a completed file mutation. */
  function notifyPackagesChanged() {
    try {
      options.onPackagesChanged?.()
      notificationPending = false
    } catch {
      if (!notificationPending) console.warn('Official map change notification failed; delivery will retry.')
      notificationPending = true
    }
  }
}

async function fetchOfficialMapTile(options, url, mbtilesReaders, loadOfficialMaps) {
  const officialMaps = await loadOfficialMaps()
  const tile = parseOfficialMapTileUrl(url)

  const localTile = await readLocalPackageTile(officialMaps, tile, mbtilesReaders, options.nativeImage)
  if (localTile.status === 'hit') {
    return localTile.response
  }
  if (localTile.status === 'package_error') {
    throw new Error(localTile.message)
  }
  if (localTile.status === 'miss' && !hasConfiguredMapGenieFallback(officialMaps, tile)) {
    return { ...createNoCoverageTileResponse(), ...(tile.mapId === 'official_discovery_topo' ? { discovery: 'missing' } : {}) }
  }

  const online = await fetchMapGenieTile(options, officialMaps, tile, localTile.status === 'miss')
  return tile.mapId === 'official_discovery_topo' ? { ...online, discovery: 'online' } : online
}

function createNoCoverageTileResponse() {
  return {
    contentType: 'image/png',
    bytesBase64: NO_COVERAGE_TILE_BASE64,
  }
}

function hasConfiguredMapGenieFallback(officialMaps, tile) {
  return (
    officialMaps?.sourceType === 'mapgenie_file' &&
    officialMaps.status === 'configured' &&
    typeof officialMaps.sourcePath === 'string' &&
    officialMaps.sourcePath.trim() !== '' &&
    Array.isArray(officialMaps.availableSources) &&
    officialMaps.availableSources.includes(tile.mapId)
  )
}

async function fetchMapGenieTile(options, officialMaps, tile, hadLocalMiss) {
  if (
    officialMaps?.sourceType !== 'mapgenie_file' ||
    officialMaps.status !== 'configured' ||
    typeof officialMaps.sourcePath !== 'string' ||
    officialMaps.sourcePath.trim() === ''
  ) {
    if (hadLocalMiss) {
      throw new Error('Official map package does not contain the requested tile.')
    }
    throw new Error('Official maps are not configured.')
  }

  if (!Array.isArray(officialMaps.availableSources) || !officialMaps.availableSources.includes(tile.mapId)) {
    throw new Error('Requested official map source is not configured.')
  }

  const sourceDetails = parseSourceDetails(await fs.readFile(officialMaps.sourcePath, 'utf8'))
  const serviceUrl = sourceDetails.services[tile.mapId]
  if (serviceUrl === undefined) {
    throw new Error('Configured official map source file does not contain the requested service.')
  }
  if (sourceDetails.username === '' || sourceDetails.password === '') {
    throw new Error('Configured official map source file is missing credentials.')
  }

  const request = buildMapGenieExportRequest({
    ...tile,
    password: sourceDetails.password,
    serviceUrl,
    username: sourceDetails.username,
  })
  const response = await options.fetch(request.url, {
    headers: {
      authorization: request.authorizationHeader,
    },
  })

  if (!response.ok) {
    throw new Error(`Official map request failed with HTTP ${response.status}.`)
  }

  return {
    contentType: response.headers.get('content-type') ?? 'image/png',
    bytesBase64: Buffer.from(await response.arrayBuffer()).toString('base64'),
  }
}

async function readLocalPackageTile(officialMaps, tile, mbtilesReaders, nativeImage) {
  const packages = Array.isArray(officialMaps?.packages) ? officialMaps.packages : []
  const matchingPackages = packages.filter((mapPackage) => mapPackage?.mapId === tile.mapId)
  if (matchingPackages.length === 0) {
    return { status: 'not_configured' }
  }

  const readyPackages = matchingPackages.filter(
    (mapPackage) => mapPackage?.sourceType === 'mbtiles' && mapPackage?.status === 'ready',
  )
  if (readyPackages.length === 0) {
    const missingPackage = matchingPackages.find((mapPackage) => mapPackage?.status === 'missing')
    if (missingPackage !== undefined) {
      return { status: 'package_error', message: 'Official map package is missing.' }
    }
    return { status: 'package_error', message: 'Official map package is unreadable.' }
  }

  if (tile.mapId === 'official_discovery_topo') {
    const row = await readDiscoveryTile(readyPackages, tile, mbtilesReaders.readTile,
      (hit, target) => cropDiscoveryTile(hit, target, nativeImage))
    if (row.status === 'package_error') return { status: 'package_error', message: 'Official map package is unreadable.' }
    if (row.status !== 'hit') return { status: 'miss' }
    if (row.source.z < tile.z) {
      return { status: 'hit', response: {
        sourceZoom: row.source.z, contentType: 'image/png',
        bytesBase64: row.bytes.toString('base64'),
      } }
    }
    return { status: 'hit', response: {
      ...(finestDiscoveryLevel(readyPackages) > tile.z ? { discovery: 'overview' } : {}),
      contentType: contentTypeForTileFormat(row.pack.tileFormat), bytesBase64: Buffer.from(row.bytes).toString('base64'),
    } }
  }
  for (const mapPackage of readyPackages) {
    const row = await mbtilesReaders.readTile(mapPackage, tile)
    if (row.status === 'hit') {
      return {
        status: 'hit',
        response: {
          contentType: contentTypeForTileFormat(mapPackage.tileFormat),
          bytesBase64: Buffer.from(row.bytes).toString('base64'),
        },
      }
    }
    if (row.status === 'package_error') {
      return { status: 'package_error', message: 'Official map package is unreadable.' }
    }
  }

  return { status: 'miss' }
}

function createMbtilesReaderCache(options) {
  const createReader = options.createMbtilesReader ?? createDefaultMbtilesReader
  const decodeTile = options.decodeOfficialMapTile ?? decodeOfficialMapTile
  const isCurrent = options.isPackageCurrent ?? (mapPackage =>
    isPackageIdentityCurrent(mapPackage.packagePath, mapPackage.attestation))
  const readers = new Map()
  const decodedProofs = new Map()

  return {
    synchronize: (packages) => {
      const readyFingerprints = new Map()
      for (const mapPackage of packages) {
        if (!isReadyMbtilesPackage(mapPackage)) {
          continue
        }
        readyFingerprints.set(mapPackage.packagePath, fingerprintOfficialMapPackage(mapPackage))
      }

      for (const [packagePath, entry] of readers.entries()) {
        const currentFingerprint = readyFingerprints.get(packagePath)
        if (currentFingerprint === entry.fingerprint) {
          continue
        }
        closeReader(entry.reader)
        readers.delete(packagePath)
        clearDecodedProofs(packagePath)
      }
    },
    readTile: async (mapPackage, tile) => {
      if (!isReadyMbtilesPackage(mapPackage) || !isCurrent(mapPackage)) {
        const stale = readers.get(mapPackage.packagePath)
        if (stale !== undefined) closeReader(stale.reader)
        readers.delete(mapPackage.packagePath)
        clearDecodedProofs(mapPackage.packagePath)
        return { status: 'package_error' }
      }

      const fingerprint = fingerprintOfficialMapPackage(mapPackage)
      const existing = readers.get(mapPackage.packagePath)
      if (existing !== undefined && existing.fingerprint !== fingerprint) {
        closeReader(existing.reader)
        readers.delete(mapPackage.packagePath)
        clearDecodedProofs(mapPackage.packagePath)
      }

      let entry = readers.get(mapPackage.packagePath)
      if (entry === undefined) {
        try {
          entry = {
            fingerprint,
            reader: createReader(mapPackage.packagePath),
          }
          readers.set(mapPackage.packagePath, entry)
        } catch {
          return { status: 'package_error' }
        }
      }

      try {
        const row = await entry.reader.readTile(tile)
        if (row.status === 'hit') {
          const proofKey = decodedProofKey(mapPackage.packagePath, fingerprint, tile)
          if (!decodedProofs.has(proofKey)) {
            if (!(await decodeTile(row.bytes, mapPackage.tileFormat))) {
              closeReader(entry.reader)
              readers.delete(mapPackage.packagePath)
              clearDecodedProofs(mapPackage.packagePath)
              return { status: 'package_error' }
            }
            rememberDecodedProof(proofKey)
          }
          if (!isCurrent(mapPackage)) {
            closeReader(entry.reader)
            readers.delete(mapPackage.packagePath)
            clearDecodedProofs(mapPackage.packagePath)
            return { status: 'package_error' }
          }
        }
        if (row.status === 'package_error') {
          closeReader(entry.reader)
          readers.delete(mapPackage.packagePath)
          clearDecodedProofs(mapPackage.packagePath)
        }
        return row
      } catch {
        closeReader(entry.reader)
        readers.delete(mapPackage.packagePath)
        clearDecodedProofs(mapPackage.packagePath)
        return { status: 'package_error' }
      }
    },
    closeAll: () => {
      for (const entry of readers.values()) {
        closeReader(entry.reader)
      }
      readers.clear()
      decodedProofs.clear()
    },
  }

  /** Records a successful decode proof with bounded insertion-order eviction. */
  function rememberDecodedProof(key) {
    decodedProofs.delete(key)
    decodedProofs.set(key, true)
    while (decodedProofs.size > MAX_DECODED_TILE_PROOFS) {
      const oldest = decodedProofs.keys().next().value
      if (oldest === undefined) break
      decodedProofs.delete(oldest)
    }
  }

  /** Drops every decoded proof tied to a package path before its reader is withdrawn. */
  function clearDecodedProofs(packagePath) {
    const prefix = `${packagePath}\0`
    for (const key of decodedProofs.keys()) {
      if (key.startsWith(prefix)) decodedProofs.delete(key)
    }
  }
}

function createDefaultMbtilesReader(packagePath) {
  if (typeof packagePath !== 'string' || packagePath.trim() === '') {
    throw new Error('Official map package path is invalid.')
  }

  const db = new Database(packagePath, { readonly: true, fileMustExist: true })
  let tileStatement
  try {
    tileStatement = db.prepare(
      'SELECT CASE WHEN length(tile_data) <= 4194304 THEN tile_data ELSE NULL END AS tileData FROM tiles WHERE zoom_level = ? AND tile_column = ? AND tile_row = ? LIMIT 1',
    )
  } catch (error) {
    db.close()
    throw error
  }

  return {
    readTile: (tile) => {
      try {
        const row = tileStatement.get(tile.z, tile.x, xyzToTmsY(tile.z, tile.y))
        if (row === undefined) {
          return { status: 'miss' }
        }
        if (!Buffer.isBuffer(row.tileData)) return {status: 'package_error'}
        return { status: 'hit', bytes: row.tileData }
      } catch {
        return { status: 'package_error' }
      }
    },
    close: () => {
      db.close()
    },
  }
}

function isReadyMbtilesPackage(mapPackage) {
  return (
    mapPackage?.sourceType === 'mbtiles' &&
    mapPackage?.status === 'ready' &&
    typeof mapPackage.packagePath === 'string' &&
    mapPackage.packagePath.trim() !== ''
  )
}

function fingerprintOfficialMapPackage(mapPackage) {
  return JSON.stringify({
    packagePath: mapPackage.packagePath,
    mapId: mapPackage.mapId,
    status: mapPackage.status,
    tileFormat: mapPackage.tileFormat,
    tileCount: mapPackage.tileCount,
    minZoom: mapPackage.minZoom,
    maxZoom: mapPackage.maxZoom,
    bounds: mapPackage.bounds,
    verifiedAt: mapPackage.verifiedAt,
    attestation: canonicalAttestation(mapPackage.attestation),
  })
}

/** Serializes attestation fields in a stable order for reader-cache identity. */
function canonicalAttestation(attestation) {
  if (attestation === undefined || attestation === null || typeof attestation !== 'object' || Array.isArray(attestation)) {
    return attestation
  }
  return {
    version: attestation.version,
    schemaVersion: attestation.schemaVersion,
    decoderPolicy: attestation.decoderPolicy,
    identity: attestation.identity,
    sha256: attestation.sha256,
  }
}

/** Builds a cache key scoped to one package fingerprint and tile address. */
function decodedProofKey(packagePath, fingerprint, tile) {
  return `${packagePath}\0${fingerprint}\0${tile.mapId}:${tile.z}:${tile.x}:${tile.y}`
}

function closeReader(reader) {
  try {
    reader.close()
  } catch {
    // Closing a stale readonly MBTiles handle is best-effort during settings churn.
  }
}

function xyzToTmsY(z, xyzY) {
  return 2 ** z - 1 - xyzY
}

function contentTypeForTileFormat(format) {
  const normalized = typeof format === 'string' ? format.trim().toLowerCase() : ''
  if (normalized === 'jpg' || normalized === 'jpeg') {
    return 'image/jpeg'
  }
  if (normalized === 'webp') {
    return 'image/webp'
  }
  return 'image/png'
}

function parseSourceDetails(contents) {
  const username = /^Username:\s*(\S+)/im.exec(contents)?.[1] ?? ''
  const password = /^Password:\s*(\S+)/im.exec(contents)?.[1] ?? ''
  const services = {}

  for (const [mapId, sourceName] of Object.entries(SOURCE_NAMES)) {
    const match = new RegExp(
      `\\b${escapeRegExp(sourceName)}\\b[^\\n]*(https?:\\/\\/\\S+)`,
      'i',
    ).exec(contents)
    if (match?.[1] !== undefined) {
      services[mapId] = match[1]
    }
  }

  return { username, password, services }
}

function parseOfficialMapTileUrl(url) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'sartracker-official-map:') {
    throw new Error('Official map tile URL uses an unexpected protocol.')
  }

  const match = OFFICIAL_MAP_TILE_PATTERN.exec(`${parsed.hostname}${parsed.pathname}`)
  if (match === null) {
    throw new Error('Official map tile URL is malformed.')
  }

  const mapId = match[1]
  if (!Object.hasOwn(SOURCE_NAMES, mapId)) {
    throw new Error(`Unknown official map id: ${mapId}`)
  }

  const tile = {
    mapId,
    z: readTileCoordinate(match[2], 'z'),
    x: readTileCoordinate(match[3], 'x'),
    y: readTileCoordinate(match[4], 'y'),
  }
  if (tile.z > 19 || tile.x >= 2 ** tile.z || tile.y >= 2 ** tile.z) {
    throw new Error('Official map tile coordinates are outside the supported range.')
  }
  return tile
}

function buildMapGenieExportRequest(input) {
  const url = new URL(`${normalizeMapServerUrl(input.serviceUrl)}/export`)
  url.searchParams.set('bbox', tileToWebMercatorBbox(input))
  url.searchParams.set('bboxSR', '3857')
  url.searchParams.set('imageSR', '3857')
  url.searchParams.set('size', `${TILE_SIZE},${TILE_SIZE}`)
  url.searchParams.set('format', 'png32')
  url.searchParams.set('transparent', 'false')
  url.searchParams.set('f', 'image')

  return {
    url: url.toString(),
    authorizationHeader: `Basic ${Buffer.from(`${input.username}:${input.password}`).toString('base64')}`,
  }
}

function tileToWebMercatorBbox(input) {
  const tilesPerAxis = 2 ** input.z
  const tileSizeMetres = (WEB_MERCATOR_HALF_WORLD_METRES * 2) / tilesPerAxis
  const minX = -WEB_MERCATOR_HALF_WORLD_METRES + input.x * tileSizeMetres
  const maxX = minX + tileSizeMetres
  const maxY = WEB_MERCATOR_HALF_WORLD_METRES - input.y * tileSizeMetres
  const minY = maxY - tileSizeMetres

  return [minX, minY, maxX, maxY].map(formatBboxNumber).join(',')
}

function normalizeMapServerUrl(serviceUrl) {
  const parsed = new URL(serviceUrl.trim())
  const mapServerPathEnd = parsed.pathname.toLowerCase().indexOf('/mapserver')
  if (mapServerPathEnd !== -1) {
    parsed.pathname = parsed.pathname.slice(0, mapServerPathEnd + '/MapServer'.length)
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/+$/, '')
  }

  const trimmed = serviceUrl.trim().replace(/\/+$/, '')
  return trimmed.endsWith('/wmts') ? trimmed.slice(0, -5) : trimmed
}

function readTileCoordinate(value, label) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Official map tile ${label} coordinate is invalid.`)
  }
  return parsed
}

function formatBboxNumber(value) {
  return value.toFixed(6).replace(/\.?0+$/, '')
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

module.exports = {
  createElectronOfficialMapProxy,
  NO_COVERAGE_TILE_BASE64,
}
