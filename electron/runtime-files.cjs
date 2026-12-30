const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')

const {
  sanitizeDiagnosticText,
  sanitizeDiagnosticValue,
} = require('./diagnostic-sanitizer.cjs')
const { formatStorageDiagnostics } = require('./storage-diagnostics-format.cjs')

const TRACKING_CACHE_FILE_NAME = 'tracking-cache.json'
const DIAGNOSTICS_DIR_NAME = 'diagnostics-reports'
const FORBIDDEN_DIAGNOSTICS_PATH_SEGMENTS = Object.freeze([
  'Cookies',
  'GPUCache',
  'Local Storage',
  'Session Storage',
  'Network Persistent State',
  'Trust Tokens',
  'Code Cache',
])
const DEFAULT_INCIDENT_WINDOW_MINUTES = 30
// Upper bound for the renderer support report inside one diagnostics file (DON-308).
const MAX_SUPPORT_REPORT_BYTES = 1_000_000
const MAX_SUPPORT_REPORT_LINE_BYTES = 32 * 1024
const SECRET_LINE_KEY_PATTERN = /(password|token|secret|credential|api[-_]?key|authorization)\s*[:=]/i
const REDACTED_USER_DATA_PATH = '[redacted-user-data-path]'

/**
 * Creates Electron main-process file adapters for app-owned runtime state.
 */
function createElectronRuntimeFiles(options) {
  const userDataPath = options.userDataPath
  const trackingCachePath = path.join(userDataPath, TRACKING_CACHE_FILE_NAME)

  const readRecentCrashes =
    typeof options.readRecentCrashes === 'function' ? options.readRecentCrashes : async () => []
  const readRecentLog =
    typeof options.readRecentLog === 'function' ? options.readRecentLog : async () => []
  const readStorageDiagnostics =
    typeof options.readStorageDiagnostics === 'function'
      ? options.readStorageDiagnostics
      : async () => null

  return {
    readTrackingCache,
    writeTrackingCache,
    exportDiagnosticsReport,
    exportSupportBundle,
  }

  async function readTrackingCache() {
    try {
      return await fs.readFile(trackingCachePath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return null
      }
      throw new Error(`Failed to read tracking cache: ${error.message}`)
    }
  }

  async function writeTrackingCache(contents) {
    await writeTextAtomically(trackingCachePath, contents)
    return trackingCachePath
  }

  async function exportDiagnosticsReport(input) {
    return writeReport(input.fileName, await buildReport(input.contents))
  }

  async function exportSupportBundle(input) {
    const incidentWindow = normalizeIncidentWindow(input?.timeFrame)
    const [report, crashes, logResult, storageDiagnostics] = await Promise.all([
      buildReport(input.contents),
      readRecentCrashes().catch(() => null),
      readRecentLog()
        .then((entries) => ({ entries, unavailable: false }))
        .catch(() => ({ entries: [], unavailable: true })),
      readStorageDiagnostics().catch(() => null),
    ])
    const bundle = [
      report,
      ...(incidentWindow === null ? [] : [formatIncidentWindow(incidentWindow), '']),
      crashes === null
        ? '[crash-history]\ncrash history unavailable: read failed'
        : formatCrashHistory(filterEntriesByIncidentWindow(crashes, incidentWindow), userDataPath),
      '',
      formatRuntimeLog(filterEntriesByIncidentWindow(logResult.entries, incidentWindow), userDataPath, logResult.unavailable),
      '',
      formatStorageDiagnostics(storageDiagnostics ?? {}),
      '',
    ].join('\n')
    return writeReport(input.fileName, bundle)
  }

  async function buildReport(contents) {
    let settings = null
    try {
      settings = await options.loadSettings()
    } catch {
      // Startup support export must survive the same corrupt settings that
      // caused the fault shell. The report states the unavailable boundary
      // instead of substituting apparently valid settings.
    }
    return buildElectronDiagnosticsReport({
      contents,
      settings,
      appVersion: options.appVersion,
      versions: options.versions,
      platform: options.platform,
      userDataPath,
      safeStorageBackend: options.safeStorageBackend(),
    })
  }

  async function writeReport(fileName, contents) {
    const safeName = sanitizeReportFileName(fileName)
    const reportPath = path.join(userDataPath, DIAGNOSTICS_DIR_NAME, safeName)
    await writeTextAtomically(
      reportPath,
      redactPrivateSystemPaths(redactUserDataPath(contents, userDataPath)),
    )
    return reportPath
  }
}

/**
 * Removes the exact app-owned profile directory from exported diagnostics while
 * retaining useful relative file names beneath a stable placeholder.
 */
function redactUserDataPath(contents, userDataPath) {
  const rawPath = String(userDataPath)
  const pathVariants = new Set([
    rawPath,
    rawPath.replaceAll('\\', '/'),
  ])
  const variants = new Set(pathVariants)
  for (const variant of pathVariants) {
    variants.add(JSON.stringify(variant).slice(1, -1))
  }
  let redacted = String(contents)
  for (const variant of [...variants].sort((left, right) => right.length - left.length)) {
    if (variant !== '') {
      redacted = redacted.replaceAll(variant, REDACTED_USER_DATA_PATH)
    }
  }
  return redacted
}

/** Redacts absolute temporary/system paths after exact userData replacement. */
function redactPrivateSystemPaths(contents) {
  return String(contents).replace(/(\/(?:private|tmp|var)\/)[^\s\\"]+/g, '$1[redacted]')
}

function formatIncidentWindow(incidentWindow) {
  return [
    '[incident-window]',
    `incident time: ${incidentWindow.incidentAt}`,
    `window start: ${incidentWindow.startAt}`,
    `window end: ${incidentWindow.endAt}`,
    `window before minutes: ${incidentWindow.beforeMinutes}`,
    `window after minutes: ${incidentWindow.afterMinutes}`,
  ].join('\n')
}

function formatCrashHistory(crashes, userDataPath) {
  const entries = Array.isArray(crashes) ? crashes : []
  const lines = ['[crash-history]', `crash count: ${entries.length}`]
  if (entries.length === 0) {
    lines.push('no crashes recorded since last clean exit')
    return lines.join('\n')
  }
  for (const crash of entries) {
    const ts = readDiagnosticsValue(crash?.ts, 'unknown-time')
    const kind = readDiagnosticsValue(crash?.kind, 'unknown')
    const summary = sanitizeDiagnosticsText(redactUserDataPath(
      readDiagnosticsValue(crash?.summary, '(no summary)'), userDataPath,
    ))
    lines.push(`${ts} ${kind}: ${summary}`)
    const detail = sanitizeDiagnosticsText(redactUserDataPath(
      readDiagnosticsValue(crash?.detail, ''), userDataPath,
    ))
    if (detail !== '') {
      lines.push(`  detail: ${detail}`)
    }
  }
  return lines.join('\n')
}

function formatRuntimeLog(logEntries, userDataPath, unavailable = false) {
  const entries = Array.isArray(logEntries) ? logEntries : []
  const lines = ['[runtime-log]']
  if (unavailable) {
    lines.push('runtime log unavailable: read failed')
    return lines.join('\n')
  }
  if (entries.length === 0) {
    lines.push('no runtime log entries recorded')
    return lines.join('\n')
  }
  for (const entry of entries) {
    // Re-sanitize on export as well as on write so support bundles remain safe
    // when a profile contains logs persisted by an older app version.
    const sanitizedEntry = entry !== null && typeof entry === 'object'
      ? sanitizeDiagnosticValue(redactUserDataPathsInValue(entry, userDataPath))
      : sanitizeDiagnosticValue(redactUserDataPath(String(entry), userDataPath))
    const encodedEntry = safeJsonStringify(sanitizedEntry)
    lines.push(sanitizeDiagnosticsText(redactUserDataPath(
      encodedEntry ?? '[redacted-unsupported-value]', userDataPath,
    )))
  }
  return lines.join('\n')
}

/** Replaces the exact profile path in legacy structured values without invoking user hooks. */
function redactUserDataPathsInValue(value, userDataPath) {
  if (typeof value === 'string') {
    return redactUserDataPath(value, userDataPath)
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUserDataPathsInValue(item, userDataPath))
  }
  if (value !== null && typeof value === 'object') {
    let entries
    try {
      entries = Object.entries(value)
    } catch {
      return '[redacted-unsupported-value]'
    }
    const redacted = Object.create(null)
    for (const [key, nestedValue] of entries) {
      if (key === 'toJSON') continue
      redacted[key] = redactUserDataPathsInValue(nestedValue, userDataPath)
    }
    return redacted
  }
  return value
}

function buildElectronDiagnosticsReport(input) {
  const dataSource = input.settings?.dataSource
  const officialMaps = input.settings?.officialMaps
  return [
    '[electron]',
    `app version: ${readDiagnosticsValue(input.appVersion, 'unknown')}`,
    `electron: ${input.versions.electron}`,
    `chrome: ${input.versions.chrome}`,
    `node: ${input.versions.node}`,
    `platform: ${input.platform}`,
    `os release: ${os.release()}`,
    `userData path: ${REDACTED_USER_DATA_PATH}`,
    `safeStorage backend: ${input.safeStorageBackend}`,
    `credential storage: local-file`,
    `settings status: ${input.settings === null ? 'unavailable' : 'loaded'}`,
    `provider url: ${redactUrlCredentials(dataSource?.baseUrl) || 'not configured'}`,
    `auth mode: ${readDiagnosticsValue(dataSource?.authMode, 'unknown')}`,
    `secret present: ${
      dataSource === undefined ? 'unknown' : dataSource.secretPresent === true ? 'yes' : 'no'
    }`,
    `official maps: ${officialMaps?.status ?? 'unknown'}`,
    `official map source type: ${officialMaps?.sourceType ?? 'unknown'}`,
    `official map services: ${officialMaps?.serviceCount ?? 0}`,
    ...formatOfficialMapPackages(officialMaps?.packages),
    '',
    '[support-report]',
    sanitizeSupportReportText(redactUserDataPath(input.contents, input.userDataPath)),
    '',
  ].join('\n')
}

/**
 * Sanitizes the renderer support report as one text, so redaction that spans
 * lines still applies, then caps it by whole lines with a visible note
 * (DON-308). It used to pass one 32 KB bound and was replaced wholesale.
 *
 * @param {string} contents renderer support report text
 * @returns {string} sanitized, bounded report text
 */
function sanitizeSupportReportText(contents) {
  const lines = sanitizeDiagnosticsText(contents, { bounded: false }).split('\n')
  const kept = []
  let bytes = 0
  for (const line of lines) {
    const sanitized = Buffer.byteLength(line) > MAX_SUPPORT_REPORT_LINE_BYTES
      ? '[redacted-structured-value-too-large]'
      : line
    const lineBytes = Buffer.byteLength(sanitized) + 1
    if (bytes + lineBytes > MAX_SUPPORT_REPORT_BYTES) break
    kept.push(sanitized)
    bytes += lineBytes
  }
  if (kept.length < lines.length) {
    kept.push(`[support report truncated: ${kept.length} of ${lines.length} lines shown]`)
  }
  return kept.join('\n')
}

function formatOfficialMapPackages(input) {
  const packages = Array.isArray(input) ? input : []
  const readyCount = packages.filter((mapPackage) => mapPackage?.status === 'ready').length
  return [
    `official map packages: ${packages.length}`,
    `official map packages ready: ${readyCount}`,
    ...packages.map((mapPackage, index) => formatOfficialMapPackage(mapPackage, index + 1)),
  ]
}

function formatOfficialMapPackage(mapPackage, index) {
  const mapId = readDiagnosticsValue(mapPackage?.mapId, 'unknown')
  const status = readDiagnosticsValue(mapPackage?.status, 'unknown')
  const sourceType = readDiagnosticsValue(mapPackage?.sourceType, 'unknown')
  const details = [`official map package ${index}: ${mapId} ${status} ${sourceType}`]
  if (Number.isFinite(mapPackage?.minZoom) && Number.isFinite(mapPackage?.maxZoom)) {
    details.push(`z${mapPackage.minZoom}-z${mapPackage.maxZoom}`)
  }
  if (Number.isFinite(mapPackage?.tileCount) && mapPackage.tileCount > 0) {
    details.push(`tiles=${mapPackage.tileCount}`)
  }
  if (Number.isFinite(mapPackage?.sizeBytes) && mapPackage.sizeBytes > 0) {
    details.push(`size=${mapPackage.sizeBytes}`)
  }
  const tileFormat = readDiagnosticsValue(mapPackage?.tileFormat, '')
  if (tileFormat !== '') {
    details.push(`format=${tileFormat}`)
  }
  if (Array.isArray(mapPackage?.bounds) && mapPackage.bounds.length === 4) {
    details.push(`bounds=${mapPackage.bounds.map(formatCoordinate).join(',')}`)
  }
  const verifiedAt = readDiagnosticsValue(mapPackage?.verifiedAt, '')
  if (verifiedAt !== '') {
    details.push(`verified=${verifiedAt}`)
  }
  return details.join(' ')
}

function readDiagnosticsValue(input, fallback) {
  return typeof input === 'string' && input.trim() !== '' ? input.trim() : fallback
}

function normalizeIncidentWindow(input) {
  if (input === null || typeof input !== 'object') {
    return null
  }
  const incidentMs = Date.parse(input.incidentAt)
  if (!Number.isFinite(incidentMs)) {
    return null
  }
  const beforeMinutes = normalizeWindowMinutes(input.beforeMinutes)
  const afterMinutes = normalizeWindowMinutes(input.afterMinutes)
  const startMs = incidentMs - beforeMinutes * 60_000
  const endMs = incidentMs + afterMinutes * 60_000
  return {
    incidentAt: new Date(incidentMs).toISOString(),
    startAt: new Date(startMs).toISOString(),
    endAt: new Date(endMs).toISOString(),
    startMs,
    endMs,
    beforeMinutes,
    afterMinutes,
  }
}

function normalizeWindowMinutes(input) {
  return Number.isFinite(input) && input >= 0 ? input : DEFAULT_INCIDENT_WINDOW_MINUTES
}

function filterEntriesByIncidentWindow(entries, incidentWindow) {
  if (incidentWindow === null) {
    return Array.isArray(entries) ? entries : []
  }
  if (!Array.isArray(entries)) {
    return []
  }
  return entries.filter((entry) => {
    const timestampMs = Date.parse(entry?.ts)
    return (
      Number.isFinite(timestampMs) &&
      timestampMs >= incidentWindow.startMs &&
      timestampMs <= incidentWindow.endMs
    )
  })
}

function formatCoordinate(input) {
  const value = Number(input)
  if (!Number.isFinite(value)) {
    return 'unknown'
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(2)
}

async function writeTextAtomically(filePath, contents) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  await fs.writeFile(tempPath, contents, 'utf8')
  await fs.rename(tempPath, filePath)
}

function sanitizeReportFileName(input) {
  const trimmed = typeof input === 'string' ? input.trim() : ''
  if (trimmed === '') {
    throw new Error('Diagnostics report file name is required.')
  }

  const baseName = path.basename(trimmed)
  const sanitized = baseName.replace(/[/:*?"<>|\\]/g, '-')
  if (sanitized.trim() === '') {
    throw new Error('Diagnostics report file name is invalid.')
  }

  return sanitized
}

function sanitizeDiagnosticsText(contents, options = {}) {
  let sanitized = sanitizeDiagnosticText(contents, new Set(), options)

  for (const segment of FORBIDDEN_DIAGNOSTICS_PATH_SEGMENTS) {
    sanitized = sanitized.replaceAll(segment, '[redacted-path-segment]')
  }

  return sanitized
    .split('\n')
    .map((line) => {
      if (line.trimStart().startsWith('{')) {
        return line
      }
      if (SECRET_LINE_KEY_PATTERN.test(line)) {
        return line.replace(
          /((?:password|token|secret|credential|api[-_]?key|authorization)\s*[:=]\s*).+$/iu,
          '$1[redacted]',
        )
      }
      return line
    })
    .join('\n')
}

function safeJsonStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

function redactUrlCredentials(input) {
  const value = readDiagnosticsValue(input, '')
  if (value === '') {
    return ''
  }
  try {
    const parsed = new URL(value)
    if (parsed.username !== '' || parsed.password !== '') {
      parsed.username = '[redacted]'
      parsed.password = ''
    }
    if (parsed.search !== '') {
      parsed.search = '?[redacted]'
    }
    if (parsed.hash !== '') {
      parsed.hash = '#[redacted]'
    }
    return sanitizeDiagnosticText(parsed.toString().replace(/\/$/, ''))
  } catch {
    return '[invalid provider URL]'
  }
}

module.exports = {
  FORBIDDEN_DIAGNOSTICS_PATH_SEGMENTS,
  createElectronRuntimeFiles,
  redactUserDataPath,
}
