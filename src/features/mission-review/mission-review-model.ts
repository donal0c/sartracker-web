import type { LostHistory } from '../../../shared/lost-history.mjs'
import type {
  Device,
  Drawing,
  GpxTrackImport,
  Helicopter,
  Marker,
  Mission,
  MissionEvent,
  MissionStoreInfo,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { archiveFailureDescription } from '../mission/archive-failure-guidance'
import { buildLayerCatalogTree } from '../layers/layer-catalog-builder'
import { parseHelicopterLastUpdate } from '../helicopters/helicopter-observation-time'
import { readMarkerGridReference } from '../markers/marker-draft'
import type {
  LayerCatalogMetadataEntry,
  LayerCatalogRootNode,
} from '../layers/layer-catalog-types'
import type { NormalizedTrackingDevice } from '../tracking/tracking-types'

export type MissionReviewSummary = {
  readonly missionName: string
  readonly missionStatus: Mission['status']
  readonly startedAtDisplay: string
  readonly finishedAtDisplay: string
  readonly pausedDurationDisplay: string
  readonly noteSummary: string
  readonly databasePath: string
  readonly backupPath: string
  readonly layerCount: number
  readonly featureCount: number
  readonly markerCount: number
  readonly drawingCount: number
  readonly trackingDeviceCount: number
  readonly breadcrumbCount: number
  readonly eventCount: number
  readonly gpxImportCount: number
}

export type MissionReviewEventRow = {
  readonly id: string
  readonly timestampDisplay: string
  readonly eventType: string
  readonly title: string
  readonly description: string
  readonly rawDetails: Record<string, unknown> | null
}

export type MissionReviewMarkerRow = {
  readonly id: string
  readonly type: Marker['type']
  readonly name: string
  readonly description: string
  readonly lat: number
  readonly lon: number
  readonly createdAtDisplay: string
  readonly updatedAtDisplay: string
  readonly coordinateDisplay: string
  readonly searchText: string
  readonly detailRows: readonly { readonly label: string; readonly value: string }[]
  readonly historyRows: readonly MissionReviewEventRow[]
  readonly attachmentPath: string | null
}

export type MissionReviewSnapshot = {
  readonly mission: Mission
  readonly correctionAuthorized: boolean
  readonly finishKnownAt?: string | undefined
  readonly lostHistory?: LostHistory | undefined
  readonly summary: MissionReviewSummary
  readonly eventRows: readonly MissionReviewEventRow[]
  readonly markerRows: readonly MissionReviewMarkerRow[]
  readonly layerRoot: LayerCatalogRootNode
}

type BuildMissionReviewSnapshotInput = {
  readonly mission: Mission
  readonly correctionAuthorized?: boolean
  readonly finishKnownAt?: string | undefined
  readonly lostHistory?: LostHistory | undefined
  readonly info: MissionStoreInfo
  readonly events: readonly MissionEvent[]
  readonly markers: readonly Marker[]
  readonly devices: readonly Device[]
  readonly breadcrumbCount: number
  readonly drawings: readonly Drawing[]
  readonly helicopters: readonly Helicopter[]
  readonly gpxImports: readonly GpxTrackImport[]
  readonly layerMetadata: readonly LayerCatalogMetadataEntry[]
}

export function buildMissionReviewSnapshot(
  input: BuildMissionReviewSnapshotInput,
): MissionReviewSnapshot {
  const catalogRoot = buildLayerCatalogTree({
    missionId: input.mission.id,
    devices: input.devices.map(normalizeReviewDevice),
    markers: input.markers,
    drawings: input.drawings.filter((drawing) => drawing.temporary_measure !== true),
    helicopters: input.helicopters,
    gpxImports: input.gpxImports,
    measurements: [],
    metadataEntries: input.layerMetadata,
  })
  const layerCount = catalogRoot.children.reduce((count, group) => count + group.children.length, 0)
  const featureCount = countUniqueCatalogFeatures(catalogRoot)

  const eventsByMarkerId = indexEventsByMarkerId(input.events)

  return {
    mission: input.mission,
    correctionAuthorized: input.correctionAuthorized === true,
    finishKnownAt: input.finishKnownAt,
    lostHistory: input.lostHistory,
    summary: {
      missionName: input.mission.name,
      missionStatus: input.mission.status,
      startedAtDisplay: formatTimestamp(input.mission.start_time),
      finishedAtDisplay: input.mission.finish_time === null ? 'In progress' : formatTimestamp(input.mission.finish_time),
      pausedDurationDisplay: formatDuration(input.mission.paused_seconds),
      noteSummary: input.mission.notes?.trim() || 'No mission notes recorded.',
      databasePath: input.info.database_path,
      backupPath: input.info.backup_path,
      layerCount,
      featureCount,
      markerCount: input.markers.length,
      drawingCount: input.drawings.filter((drawing) => drawing.temporary_measure !== true).length,
      trackingDeviceCount: input.devices.length,
      breadcrumbCount: input.breadcrumbCount,
      eventCount: input.events.length,
      gpxImportCount: input.gpxImports.length,
    },
    eventRows: input.events.map(buildEventRow),
    markerRows: input.markers.map((marker) => buildMarkerRow(marker, eventsByMarkerId)),
    layerRoot: catalogRoot,
  }
}

function countUniqueCatalogFeatures(catalogRoot: LayerCatalogRootNode): number {
  const uniqueFeatureKeys = new Set<string>()
  for (const group of catalogRoot.children) {
    for (const layer of group.children) {
      for (const child of layer.children) {
        const entity = child.entity
        if (entity === null) {
          uniqueFeatureKeys.add(child.id)
          continue
        }

        if (entity.type === 'device') {
          uniqueFeatureKeys.add(`device:${entity.device.device_id}`)
        } else if (entity.type === 'helicopter') {
          uniqueFeatureKeys.add(`helicopter:${entity.helicopter.id}`)
        } else if (entity.type === 'marker') {
          uniqueFeatureKeys.add(`marker:${entity.marker.id}`)
        } else if (entity.type === 'drawing') {
          uniqueFeatureKeys.add(`drawing:${entity.drawing.id}`)
        } else if (entity.type === 'gpx_import') {
          uniqueFeatureKeys.add(`gpx:${entity.gpxImport.id}`)
        } else if (entity.type === 'measurement') {
          uniqueFeatureKeys.add(`measurement:${entity.measurement.id}`)
        }
      }
    }
  }

  return uniqueFeatureKeys.size
}

export function filterMissionReviewMarkers(
  markerRows: readonly MissionReviewMarkerRow[],
  options: {
    readonly query: string
    readonly type: Marker['type'] | 'all'
  },
): readonly MissionReviewMarkerRow[] {
  const normalizedQuery = options.query.trim().toLowerCase()

  return markerRows.filter((row) => {
    if (options.type !== 'all' && row.type !== options.type) {
      return false
    }

    if (normalizedQuery === '') {
      return true
    }

    return row.searchText.includes(normalizedQuery)
  })
}

function buildEventRow(event: MissionEvent): MissionReviewEventRow {
  const details = parseEventDetails(event.details_json)
  const eventMeta = EVENT_TITLES[event.event_type] ?? {
    title: humanizeEventType(event.event_type),
    description: null,
  }

  return {
    id: event.id,
    timestampDisplay: formatEventTimestamp(event),
    eventType: event.event_type,
    title: eventMeta.title,
    description: describeMissionEvent(event.event_type, details, eventMeta.description),
    rawDetails: details,
  }
}

/**
 * Formats an event's own time. Earlier versions stored the typed helicopter Last
 * Update here unchecked, so an unreadable one is shown as recorded, not guessed.
 */
function formatEventTimestamp(event: MissionEvent): string {
  const isHelicopterSave = event.event_type === 'helicopter_created' || event.event_type === 'helicopter_updated'
  return isHelicopterSave && parseHelicopterLastUpdate(event.timestamp) === null
    ? `${event.timestamp} (unverified time)`
    : formatTimestamp(event.timestamp)
}

/** Describes a recorded observation time without turning an unreadable one into a believable date. */
function describeHelicopterLastUpdate(lastUpdate: string | null): string {
  if (lastUpdate === null) return ''
  return parseHelicopterLastUpdate(lastUpdate) === null
    ? ` Last Update recorded as "${lastUpdate}" (unverified: not a full, valid date and time with a time zone).`
    : ` Last Update: ${formatTimestamp(lastUpdate)}.`
}

function buildMarkerRow(
  marker: Marker,
  eventsByMarkerId: Map<string, readonly MissionEvent[]>,
): MissionReviewMarkerRow {
  const latDisplay = formatCoordinate(marker.lat)
  const lonDisplay = formatCoordinate(marker.lon)
  const detailRows = [
    { label: 'Created', value: formatTimestamp(marker.created_at) },
    { label: 'Updated', value: formatTimestamp(marker.updated_at) },
    { label: 'Latitude', value: latDisplay },
    { label: 'Longitude', value: lonDisplay },
    { label: 'Irish Grid', value: readMarkerGridReference(marker).tm65GridRef },
    { label: 'ITM', value: formatItm(marker.irish_grid_e, marker.irish_grid_n) },
    ...buildMarkerSpecificDetails(marker),
  ]

  const searchText = [
    marker.type,
    marker.name,
    marker.description ?? '',
    marker.subject_category ?? '',
    marker.clue_type ?? '',
    marker.found_by ?? '',
    marker.hazard_type ?? '',
    marker.severity ?? '',
    marker.condition ?? '',
    marker.treatment ?? '',
    marker.evacuation_priority ?? '',
    marker.updated_by ?? '',
    marker.coordinator_ids ?? '',
    marker.attachment_path ?? '',
  ]
    .join(' ')
    .toLowerCase()

  return {
    id: marker.id,
    type: marker.type,
    name: marker.name,
    description: marker.description?.trim() || 'No description recorded.',
    lat: marker.lat,
    lon: marker.lon,
    createdAtDisplay: formatTimestamp(marker.created_at),
    updatedAtDisplay: formatTimestamp(marker.updated_at),
    coordinateDisplay: `${latDisplay}, ${lonDisplay}`,
    searchText,
    detailRows,
    historyRows: (eventsByMarkerId.get(marker.id) ?? []).map(buildEventRow).reverse(),
    attachmentPath: marker.attachment_path,
  }
}

function buildMarkerSpecificDetails(
  marker: Marker,
): readonly { readonly label: string; readonly value: string }[] {
  const rows: { label: string; value: string }[] = []

  if (marker.subject_category !== null) {
    rows.push({ label: 'Subject Category', value: marker.subject_category })
  }
  if (marker.clue_type !== null) {
    rows.push({ label: 'Clue Type', value: marker.clue_type })
  }
  if (marker.confidence !== null) {
    rows.push({ label: 'Confidence', value: marker.confidence.toFixed(2) })
  }
  if (marker.found_by !== null) {
    rows.push({ label: 'Found By', value: marker.found_by })
  }
  if (marker.hazard_type !== null) {
    rows.push({ label: 'Hazard Type', value: marker.hazard_type })
  }
  if (marker.severity !== null) {
    rows.push({ label: 'Severity', value: marker.severity })
  }
  if (marker.condition !== null) {
    rows.push({ label: 'Condition', value: marker.condition })
  }
  if (marker.treatment !== null) {
    rows.push({ label: 'Treatment', value: marker.treatment })
  }
  if (marker.evacuation_priority !== null) {
    rows.push({ label: 'Evac Priority', value: marker.evacuation_priority })
  }
  if (marker.updated_by !== null) {
    rows.push({ label: 'Updated By', value: marker.updated_by })
  }
  if (marker.coordinator_ids !== null) {
    rows.push({ label: 'Coordinator IDs', value: marker.coordinator_ids })
  }
  if (marker.attachment_path !== null) {
    rows.push({ label: 'Attachment Path', value: marker.attachment_path })
  }

  return rows
}

/**
 * Pre-indexes events by marker_id so marker history rows can be built in O(n) instead of O(n*m).
 */
function indexEventsByMarkerId(
  events: readonly MissionEvent[],
): Map<string, readonly MissionEvent[]> {
  const index = new Map<string, MissionEvent[]>()
  for (const event of events) {
    const details = parseEventDetails(event.details_json)
    const markerId = readString(details, 'marker_id')
    if (markerId !== null) {
      const existing = index.get(markerId)
      if (existing !== undefined) {
        existing.push(event)
      } else {
        index.set(markerId, [event])
      }
    }
  }
  return index
}

function normalizeReviewDevice(device: Device): NormalizedTrackingDevice {
  return {
    device_id: device.device_id,
    name: device.name,
    status: device.status,
    last_seen: device.last_seen,
    unique_id: null,
    category: null,
  }
}

function parseEventDetails(detailsJson: string | null): Record<string, unknown> | null {
  if (detailsJson === null) {
    return null
  }

  try {
    const parsed = JSON.parse(detailsJson) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function describeMissionEvent(
  eventType: string,
  details: Record<string, unknown> | null,
  fallback: string | null,
): string {
  const name = readString(details, 'name')
  const markerType = readString(details, 'marker_type')
  const drawingType = readString(details, 'drawing_type')
  const deviceId = readString(details, 'device_id')
  const archivePath = readString(details, 'archive_path')
  const updatedBy = readString(details, 'updated_by')
  const attachmentPath = readString(details, 'attachment_path')
  const adminName = readApprovers(details) ?? readString(details, 'admin_name')
  const reason = readString(details, 'reason')
  const sourcePath = readString(details, 'source_path')
  const fileName = readString(details, 'file_name')
  const displayName = readString(details, 'display_name')

  switch (eventType) {
    case 'mission_created':
      return name === null ? 'Mission created.' : `Mission created as ${name}.`
    case 'mission_paused':
      return reason === 'recovery_hold'
        ? 'Paused automatically after an unexpected shutdown, until the operator chose to resume.'
        : 'Mission paused.'
    case 'mission_resumed':
      return reason === 'recovery_resume'
        ? 'Resumed by the operator after an unexpected shutdown.'
        : 'Mission resumed.'
    case 'device_created':
    case 'device_updated':
      return deviceId === null ? 'Tracking device updated.' : `Tracking device ${deviceId} updated.`
    case 'position_recorded':
      return deviceId === null ? 'Position recorded.' : `Position recorded for ${deviceId}.`
    case 'marker_created':
    case 'marker_updated':
      return [
        name === null ? 'Marker saved.' : `${markerType ?? 'marker'} saved as ${name}.`,
        details?.received_day_label === null ? 'Day received cleared.' :
          typeof details?.received_day_label === 'string' ? `Day received at save: ${details.received_day_label}.` : null,
        updatedBy === null ? null : `Updated by ${updatedBy}.`,
        attachmentPath === null ? null : `Attachment: ${attachmentPath}.`,
      ]
        .filter((value): value is string => value !== null)
        .join(' ')
    case 'marker_deleted':
      return name === null ? 'Marker retired; history retained.' : `${markerType ?? 'marker'} ${name} retired; history retained.`
    case 'drawing_created':
    case 'drawing_updated':
      return (name === null ? 'Drawing saved.' : `${drawingType ?? 'drawing'} saved as ${name}.`) +
        (Array.isArray(details?.search_day_labels) && details.search_day_labels.every(label => typeof label === 'string')
          ? details.search_day_labels.length ? ` Search days at save: ${details.search_day_labels.join(', ')}.` : ' Search days cleared.'
          : '')
    case 'drawing_deleted':
      return name === null ? 'Drawing retired; history retained.' : `${drawingType ?? 'drawing'} ${name} retired; history retained.`
    case 'helicopter_created':
    case 'helicopter_updated': {
      const callSign = readString(details, 'call_sign')
      const lastUpdate = readString(details, 'last_update')
      return `${callSign === null ? 'Helicopter saved.' : `Helicopter saved as ${callSign}.`}`
        + describeHelicopterLastUpdate(lastUpdate)
    }
    case 'breadcrumbs_removed': {
      const count = readCount(details, 'position_count')
      const reason = readString(details, 'reason')
      return `${count === null ? 'Breadcrumbs' : `${count.toLocaleString('en-IE')} ${count === 1 ? 'breadcrumb' : 'breadcrumbs'}`} removed from the map. The positions are kept.`
        + `${reason === null ? '' : ` Reason: ${reason}`}`
    }
    case 'breadcrumbs_restored': {
      if (details?.damaged === true) return 'Damaged removal record cleared. It was hiding no breadcrumbs.'
      const count = readCount(details, 'position_count')
      return `${count === null ? 'Breadcrumbs' : `${count.toLocaleString('en-IE')} ${count === 1 ? 'breadcrumb' : 'breadcrumbs'}`} put back on the map.`
    }
    case 'gpx_import_created':
    case 'gpx_import_updated':
      return [
        displayName === null ? 'GPX import saved.' : `GPX import saved as ${displayName}.`,
        fileName === null ? null : `File: ${fileName}.`,
        sourcePath === null ? null : `Source: ${sourcePath}.`,
      ]
        .filter((value): value is string => value !== null)
        .join(' ')
    case 'gpx_import_deleted':
      return displayName === null ? 'GPX import retired; evidence retained.' : `GPX import ${displayName} retired; evidence retained.`
    case 'gpx_import_restored':
      return [
        displayName === null ? 'Retired GPX import restored.' : `Retired GPX import ${displayName} restored.`,
        sourcePath === null ? null : `Source: ${sourcePath}.`,
      ]
        .filter((value): value is string => value !== null)
        .join(' ')
    case 'gpx_import_file_separated':
      return `${fileName ?? 'A GPX file'} changed and no longer matches the file it shared a track with`
        + (details?.joined_existing_track === true
          ? '. It now matches another track already in the mission and shares that one.'
          : ', so it now has its own track.')
        + `${sourcePath === null ? '' : ` Source: ${sourcePath}.`}`
    case 'gpx_import_outing_cleared':
      return `${displayName === null ? 'A GPX track' : `GPX track ${displayName}`} no longer has an outing, because the outing may belong to a different file that shared the track. Check the track and choose its outing again.`
    case 'gpx_import_source_reassigned': {
      const previousPath = readString(details, 'previous_source_path')
      return `${displayName === null ? 'A GPX track' : `GPX track ${displayName}`} stays with the other file that shared it.`
        + `${sourcePath === null ? '' : ` Source: ${sourcePath}.`}`
        + `${previousPath === null ? '' : ` Changed file: ${previousPath}.`}`
    }
    case 'gpx_import_batch_interrupted': {
      const completed = readCount(details, 'completed_files')
      const total = readCount(details, 'total_files')
      const failed = readCount(details, 'failed_files')
      if (completed === null || total === null) return 'GPX import stopped part way; its files were settled for review.'
      return `GPX import stopped part way: ${completed} of ${total} file${total === 1 ? '' : 's'} imported`
        + `${failed === null ? '' : `, ${failed} listed as import issues`}.`
    }
    case 'participant_history_rows_left_out': {
      const historyDeviceId = readString(details, 'traccar_device_id')
      const from = readString(details, 'window_from')
      const to = readString(details, 'window_to')
      const count = readCount(details, 'rejected_count')
      if (historyDeviceId === null || from === null || to === null || count === null) {
        return 'Earlier positions the tracking server sent were unusable and left out of the trail.'
      }
      return `${count} unusable ${count === 1 ? 'row' : 'rows'} left out of the trail of device ${historyDeviceId}`
        + ` between ${from} and ${to}.`
        + `${readCount(details, 'usable_count') === 0 ? ' The server sent no usable position for that period.' : ''}`
    }
    case 'participant_history_none_received':
      return `The tracking server had no positions for device ${readString(details, 'traccar_device_id') ?? 'unknown'}`
        + ` from ${readString(details, 'window_from') ?? 'unknown'} to ${readString(details, 'window_to') ?? 'unknown'}.`
    case 'mission_archived':
    case 'mission_archive_succeeded':
      return archivePath === null ? 'Mission archive created.' : `Archive created at ${archivePath}.`
    case 'mission_archive_failed': {
      // Encrypted archives save a code; older ZIP archives saved the error text.
      const error = readString(details, 'error')
      const errorCode = readString(details, 'error_code')
      if (error !== null) return `Archive failed: ${error}`
      return errorCode === null ? 'Archive failed. No reason was recorded.' : archiveFailureDescription(errorCode)
    }
    case 'mission_archive_leftover_cleared':
      return readString(details, 'custody_outcome') === 'source_absent'
        ? 'The unfinished copy from a cancelled archive was already gone. No finished archive was changed.'
        : 'The unfinished copy from a cancelled archive was cleared to free its space. An empty file stays in its place. No finished archive was changed.'
    case 'closed_edit_approved': {
      const change = [readString(details, 'change'), ...(Array.isArray(details?.lines) ? details.lines.slice(1) : [])]
        .filter((part) => typeof part === 'string').join('; ')
      return `${change === '' ? 'Change to a closed search' : change}. Admins: ${adminName ?? 'not recorded'}${reason === null ? '' : ` (${reason})`}.`
    }
    case 'mission_finished_with_lost_history':
      return `Finished although tracker history was missing. ${adminName ?? 'An admin'} signed that it is gone for good; SAR Tracker did not prove it.${reason === null ? '' : ` Reason: ${reason}`}`
    case 'mission_evidence_loss_acknowledged':
      return `A known gap in the evidence was accepted. Admin: ${adminName ?? 'not recorded'}${reason === null ? '' : ` (${reason})`}.`
    case 'mission_unlock_requested':
    case 'mission_unlock_denied':
    case 'mission_unlocked':
      return adminName === null
        ? fallback ?? 'Mission governance event recorded.'
        : `${fallback ?? 'Mission governance event recorded.'} Admin: ${adminName}${reason === null ? '' : ` (${reason})`}.`
    default:
      return fallback ?? 'Mission event recorded.'
  }
}

/** Names everyone who approved, or null for records made before two admins were needed [DON-220]. */
function readApprovers(details: Record<string, unknown> | null): string | null {
  if (!Array.isArray(details?.approvals)) return null
  const names = details.approvals.map((approval: unknown) =>
    readString(approval as Record<string, unknown> | null, 'admin_name') ?? 'unknown')
  return names.length === 0 ? null : names.join(' and ')
}

/** Reads a non-negative whole number from event details, or null when absent or malformed. */
function readCount(details: Record<string, unknown> | null, key: string): number | null {
  const value = details?.[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function readString(
  details: Record<string, unknown> | null,
  key: string,
): string | null {
  const value = details?.[key]
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function humanizeEventType(eventType: string): string {
  return eventType
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

/**
 * Formats a coordinate value with validation. Returns 'Invalid' for NaN/Infinity.
 */
function formatCoordinate(value: number): string {
  return Number.isFinite(value) ? value.toFixed(5) : 'Invalid'
}

/**
 * The legacy irish_grid_e/n fields store ITM. Keep the recorded values unchanged.
 */
function formatItm(easting: number, northing: number): string {
  if (!Number.isFinite(easting) || !Number.isFinite(northing)) {
    return 'Invalid'
  }
  return `${easting}, ${northing}`
}

/**
 * Formats an ISO timestamp string for display using explicit en-IE locale and 24-hour time
 * so output is deterministic across machines for after-action report reproducibility.
 */
function formatTimestamp(value: string): string {
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) {
    return value
  }

  return new Date(parsed).toLocaleString('en-IE', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
}

function formatDuration(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  return [hours, minutes, seconds].map((value) => String(value).padStart(2, '0')).join(':')
}

const EVENT_TITLES: Record<
  string,
  { readonly title: string; readonly description: string | null }
> = {
  mission_created: { title: 'Mission Created', description: null },
  mission_paused: { title: 'Mission Paused', description: 'Mission paused.' },
  mission_resumed: { title: 'Mission Resumed', description: 'Mission resumed.' },
  mission_finished: { title: 'Mission Finished', description: 'Mission finished.' },
  mission_backup_synced: { title: 'Backup Synced', description: 'Backup snapshot refreshed.' },
  mission_backup_integrity_failed: { title: 'Backup Refused', description: 'A backup copy failed its integrity check; the last good backup was kept.' },
  mission_archived: { title: 'Archive Created', description: null },
  mission_finalize_requested: { title: 'Finalize Requested', description: 'Mission finalization requested.' },
  mission_archive_succeeded: { title: 'Archive Succeeded', description: null },
  mission_archive_failed: { title: 'Archive Failed', description: null },
  mission_archive_lock_released: { title: 'Archive Lock Released', description: 'An earlier version had stopped all archiving after an unfinished archive. The unfinished copy was checked and kept, and archiving can continue.' },
  mission_archive_leftover_cleared: { title: 'Cancelled Archive Cleared', description: null },
  mission_archive_leftover_kept: { title: 'Cancelled Archive Copy Kept', description: 'An unfinished copy from a cancelled archive did not match its record, so it was left in place. Archiving is not affected. Leave the file untouched and contact support.' },
  mission_archive_leftover_failed: { title: 'Cancelled Archive Copy Not Cleared', description: 'An unfinished copy from a cancelled archive could not be cleared. Archiving is not affected. SAR Tracker tries again the next time it starts with no mission running. If no later entry says it was cleared or kept, contact support.' },
  mission_finalized: { title: 'Mission Finalized', description: 'Mission locked for review.' },
  mission_unlock_requested: { title: 'Unlock Requested', description: 'Unlock requested.' },
  mission_unlock_denied: { title: 'Unlock Denied', description: 'Unlock denied.' },
  mission_unlocked: { title: 'Mission Unlocked', description: 'Mission unlocked for correction.' },
  mission_finished_with_lost_history: { title: 'Finished Without Lost Tracker History', description: null },
  mission_evidence_loss_acknowledged: { title: 'Known Evidence Loss Accepted', description: null },
  closed_edit_approved: { title: 'Closed Search Change Approved', description: null },
  breadcrumbs_removed: { title: 'Breadcrumbs Removed From Map', description: null },
  breadcrumbs_restored: { title: 'Breadcrumbs Put Back On Map', description: null },
  gpx_import_created: { title: 'GPX Import Created', description: null },
  gpx_import_updated: { title: 'GPX Import Updated', description: null },
  gpx_import_restored: { title: 'GPX Import Restored', description: null },
  gpx_import_deleted: { title: 'GPX Import Retired', description: null },
  gpx_import_file_separated: { title: 'GPX File Left Shared Track', description: null },
  gpx_import_outing_cleared: { title: 'GPX Track Outing Removed', description: null },
  gpx_import_source_reassigned: { title: 'GPX Track Kept With Other File', description: null },
  gpx_import_batch_interrupted: { title: 'GPX Import Stopped', description: null },
}
