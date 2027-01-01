import type {
  Marker,
  MarkerType,
  UpsertMarkerInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import {
  toConfidenceLevel,
  toConfidenceScore,
  type ConfidenceLevel,
} from './marker-definitions'
import {
  formatIrishGridReference,
  formatWGS84Degrees,
  isWithinIreland,
  resolveIrishGridReference,
  tm65ToWgs84,
  wgs84ToITM,
  wgs84ToTM65,
} from '../../lib/coordinates'
import { describeSavedTextOverLimit, SAVED_NAME_LIMIT, SAVED_NOTES_LIMIT } from '../../lib/saved-text-limit'

export const MAX_CASUALTY_TREATMENT_LOG_BYTES = 512 * 1_024

export type MarkerDraftCoordinates = {
  readonly lat: number
  readonly lon: number
  readonly irishGridE: number
  readonly irishGridN: number
  readonly wgs84Display: string
  readonly tm65GridRef: string
  readonly enteredIrishGridRef: string | null
}

export type MarkerDraft = {
  readonly receivedDay?: string | null
  readonly originalDay?: string | null
  readonly dayRevision?: number
  readonly enteredAt?: string
  readonly id: string | null
  readonly type: MarkerType
  readonly name: string
  readonly description: string
  readonly coordinates: MarkerDraftCoordinates
  readonly subjectCategory: string
  readonly clueType: string
  readonly confidence: ConfidenceLevel | ''
  readonly foundBy: string
  readonly hazardType: string
  readonly severity: string
  readonly condition: string
  readonly treatment: string
  readonly evacuationPriority: string
  readonly labelSize: string
  /** Label sizes last shown for each type visited in this dialog. Never persisted. */
  readonly labelSizeByType?: Readonly<Partial<Record<MarkerType, string>>>
  readonly updatedBy: string
  readonly coordinatorIds: string
  readonly attachmentPath: string | null
  readonly attachmentName: string | null
  readonly displayOrder: number | null
}

type BuildMarkerSaveInputArgs = {
  readonly missionId: string
  readonly displayOrder: number
  readonly draft: MarkerDraft
}

/**
 * Creates a marker draft at a validated WGS84 coordinate.
 */
export function createMarkerDraftAtCoordinate(
  lat: number,
  lon: number,
  type: MarkerType = 'ipp_lkp',
): MarkerDraft {
  return createMarkerDraft(createMarkerDraftCoordinates(lat, lon), type)
}

/** Creates the common marker form state from resolved coordinates. */
function createMarkerDraft(coordinates: MarkerDraftCoordinates, type: MarkerType): MarkerDraft {
  return {
    id: null,
    type,
    name: '',
    description: '',
    coordinates,
    subjectCategory: '',
    clueType: '',
    confidence: '',
    foundBy: '',
    hazardType: '',
    severity: 'Medium',
    condition: '',
    treatment: '',
    evacuationPriority: '',
    labelSize: defaultMarkerLabelSize(type).toString(),
    updatedBy: '',
    coordinatorIds: '',
    attachmentPath: null,
    attachmentName: null,
    displayOrder: null,
  }
}

/**
 * Creates a marker draft from an operator-entered TM65 Irish Grid reference.
 */
export function createMarkerDraftFromIrishGridReference(
  gridReference: string,
  type: MarkerType = 'ipp_lkp',
): MarkerDraft {
  const { coordinate, reference } = resolveIrishGridReference(gridReference)
  const [lat, lon] = tm65ToWgs84(...coordinate)
  return createMarkerDraft(createMarkerDraftCoordinates(lat, lon, reference), type)
}

/**
 * Creates an editable draft from a persisted marker.
 */
export function createMarkerDraftFromMarker(marker: Marker): MarkerDraft {
  return {
    id: marker.id,
    receivedDay: marker.received_day_id ?? null,
    originalDay: marker.received_day_id ?? null,
    ...(marker.day_revision === undefined ? {} : { dayRevision: marker.day_revision }),
    enteredAt: marker.created_at,
    type: marker.type,
    name: marker.name,
    description: marker.description ?? '',
    coordinates: {
      lat: marker.lat,
      lon: marker.lon,
      irishGridE: marker.irish_grid_e,
      irishGridN: marker.irish_grid_n,
      wgs84Display: formatWGS84Degrees(marker.lat, marker.lon),
      ...readMarkerGridReference(marker),
    },
    subjectCategory: marker.subject_category ?? '',
    clueType: marker.clue_type ?? '',
    confidence: toConfidenceLevel(marker.confidence),
    foundBy: marker.found_by ?? '',
    hazardType: marker.hazard_type ?? '',
    severity: marker.severity ?? 'Medium',
    condition: marker.condition ?? '',
    treatment: marker.treatment ?? '',
    evacuationPriority: marker.evacuation_priority ?? '',
    labelSize: (marker.label_size ?? defaultMarkerLabelSize(marker.type)).toString(),
    updatedBy: marker.updated_by ?? '',
    coordinatorIds: marker.coordinator_ids ?? '',
    attachmentPath: marker.attachment_path,
    attachmentName: marker.attachment_path === null ? null : readFileName(marker.attachment_path),
    displayOrder: marker.display_order,
  }
}

/**
 * Changes the marker type without discarding anything the operator entered.
 *
 * Fields of the other types stay in the draft, hidden by the form, so a mistaken type
 * change can be undone by choosing the original type again. buildMarkerSaveInput stores
 * only the fields that belong to the type chosen when the marker is saved.
 */
export function changeMarkerDraftType(
  draft: MarkerDraft,
  type: MarkerType,
): MarkerDraft {
  const labelSizeByType = { ...draft.labelSizeByType, [draft.type]: draft.labelSize }
  return {
    ...draft,
    type,
    labelSize: labelSizeByType[type] ?? defaultMarkerLabelSize(type).toString(),
    labelSizeByType,
  }
}

/**
 * Appends an operator treatment update while preserving previous casualty notes.
 */
export function appendTreatmentUpdate(input: {
  readonly existingTreatment: string
  readonly note: string
  readonly timestamp: Date
  readonly updatedBy: string
}): string {
  const note = input.note.trim()
  if (note === '') {
    throw new Error('Treatment update is required.')
  }

  const entry = `${formatTreatmentUpdatePrefix(input.timestamp, input.updatedBy)}${note}`
  const existingTreatment = input.existingTreatment.trim()
  const treatment = existingTreatment === '' ? entry : `${existingTreatment}\n\n${entry}`
  assertTreatmentLogWithinBudget(treatment)

  return treatment
}

/** Returns the UTF-8 persistence size of one casualty treatment log. */
export function getTreatmentLogByteLength(value: string): number {
  return new TextEncoder().encode(value.trim()).byteLength
}

export type CasualtyRequiredField = 'name' | 'condition' | 'evacuationPriority'

/**
 * Returns the list of missing required fields for a casualty marker.
 * Non-casualty markers always return an empty array.
 */
export function getCasualtyValidationErrors(
  draft: Pick<MarkerDraft, 'type' | 'name' | 'condition' | 'evacuationPriority'>,
): readonly CasualtyRequiredField[] {
  if (draft.type !== 'casualty') {
    return []
  }

  const missing: CasualtyRequiredField[] = []
  if (draft.name.trim() === '') missing.push('name')
  if (draft.condition.trim() === '') missing.push('condition')
  if (draft.evacuationPriority.trim() === '') missing.push('evacuationPriority')
  return missing
}

/** Says which typed marker fields are too long for the save step [DON-478]. A field this type does not save is ignored. */
export function getMarkerTextLimitErrors(
  draft: Pick<MarkerDraft, 'type' | 'name' | 'description' | 'foundBy' | 'updatedBy' | 'coordinatorIds'>,
) {
  const check = (label: string, value: string, limit: number) => describeSavedTextOverLimit(label, value.trim(), limit)
  return {
    name: check('Name', draft.name, SAVED_NAME_LIMIT),
    description: check('Description', draft.description, SAVED_NOTES_LIMIT),
    foundBy: draft.type === 'clue' || draft.type === 'casualty' ? check('Found By', draft.foundBy, SAVED_NAME_LIMIT) : null,
    updatedBy: check('Updated By', draft.updatedBy, SAVED_NAME_LIMIT),
    coordinatorIds: check('Coordinator IDs', normalizeCoordinatorIds(draft.coordinatorIds), SAVED_NOTES_LIMIT),
  }
}

/**
 * Builds the backend persistence payload for a marker draft.
 */
export function buildMarkerSaveInput({
  missionId,
  displayOrder,
  draft,
}: BuildMarkerSaveInputArgs): UpsertMarkerInput {
  const normalizedName = draft.name.trim()
  if (normalizedName === '') {
    throw new Error('Marker name is required.')
  }

  if (draft.type === 'casualty') {
    if (draft.condition.trim() === '') {
      throw new Error('Casualty Status is required for casualty markers.')
    }
    if (draft.evacuationPriority.trim() === '') {
      throw new Error('Evacuation Priority is required for casualty markers.')
    }
  }

  const tooLong = getMarkerTextLimitErrors(draft)
  const problem = tooLong.name ?? tooLong.description ?? tooLong.foundBy ?? tooLong.updatedBy ?? tooLong.coordinatorIds
  if (problem !== null) throw new Error(problem)

  return {
    id: draft.id,
    mission_id: missionId,
    type: draft.type,
    name: normalizedName,
    description: normalizeOptionalText(draft.description),
    lat: draft.coordinates.lat,
    lon: draft.coordinates.lon,
    irish_grid_e: draft.coordinates.irishGridE,
    irish_grid_n: draft.coordinates.irishGridN,
    entered_irish_grid_ref: draft.coordinates.enteredIrishGridRef,
    display_order: displayOrder,
    subject_category: draft.type === 'ipp_lkp' ? normalizeOptionalText(draft.subjectCategory) : null,
    clue_type: draft.type === 'clue' ? normalizeOptionalText(draft.clueType) : null,
    ...(draft.type === 'clue' ? { received_day_id: draft.receivedDay ?? null, expected_day: draft.originalDay ?? null } : {}),
    ...(draft.dayRevision === undefined ? {} : { expected_day_revision: draft.dayRevision }),
    confidence: draft.type === 'clue' ? normalizeConfidence(draft.confidence) : null,
    found_by:
      draft.type === 'clue' || draft.type === 'casualty'
        ? normalizeOptionalText(draft.foundBy)
        : null,
    hazard_type: draft.type === 'hazard' ? normalizeOptionalText(draft.hazardType) : null,
    severity: draft.type === 'hazard' ? normalizeOptionalText(draft.severity) : null,
    condition: draft.type === 'casualty' ? normalizeOptionalText(draft.condition) : null,
    treatment: draft.type === 'casualty' ? normalizeTreatmentLog(draft.treatment) : null,
    evacuation_priority:
      draft.type === 'casualty' ? normalizeOptionalText(draft.evacuationPriority) : null,
    label_size: normalizeLabelSize(draft.labelSize),
    updated_by: normalizeOptionalText(draft.updatedBy),
    coordinator_ids: normalizeOptionalText(normalizeCoordinatorIds(draft.coordinatorIds)),
    attachment_path: draft.attachmentPath,
  }
}

/** Normalizes one complete casualty treatment log inside its evidence envelope. */
function normalizeTreatmentLog(value: string): string | null {
  const normalized = normalizeOptionalText(value)
  if (normalized === null) return null
  assertTreatmentLogWithinBudget(normalized)
  return normalized
}

/** Rejects a treatment log that cannot cross the bounded renderer/persistence seam safely. */
function assertTreatmentLogWithinBudget(value: string): void {
  if (getTreatmentLogByteLength(value) > MAX_CASUALTY_TREATMENT_LOG_BYTES) {
    throw new Error(
      `Treatment log must be ${MAX_CASUALTY_TREATMENT_LOG_BYTES} UTF-8 bytes or fewer. `
      + 'Earlier saved entries remain preserved; shorten only the newest unsaved update.',
    )
  }
}

export function defaultMarkerLabelSize(type: MarkerType): number {
  return type === 'casualty' ? 16 : 12
}

/** Builds the coordinate fields for either a map position or a typed reference. */
function createMarkerDraftCoordinates(
  lat: number,
  lon: number,
  enteredIrishGridRef: string | null = null,
): MarkerDraftCoordinates {
  // New markers must sit inside Ireland: wgs84ToITM/wgs84ToTM65 throw on offshore input,
  // and that throw is surfaced to the operator by the marker runtime's beginCreateAt.
  const [irishGridE, irishGridN] = wgs84ToITM(lat, lon)
  return {
    lat,
    lon,
    irishGridE: Math.round(irishGridE),
    irishGridN: Math.round(irishGridN),
    wgs84Display: formatWGS84Degrees(lat, lon),
    tm65GridRef: enteredIrishGridRef ?? formatIrishGridReference(...wgs84ToTM65(lat, lon)),
    enteredIrishGridRef,
  }
}

/** Keep the same verified precision in the marker dialog and Mission Review. */
export function readMarkerGridReference(marker: Marker): Pick<MarkerDraftCoordinates, 'tm65GridRef' | 'enteredIrishGridRef'> {
  const enteredIrishGridRef = readEnteredIrishGridReference(marker)
  return {
    enteredIrishGridRef,
    tm65GridRef: enteredIrishGridRef ?? describeIrishGridRef(marker.lat, marker.lon),
  }
}

/** Uses provenance only if it still describes the stored position and its ITM projection. */
function readEnteredIrishGridReference(marker: Marker): string | null {
  const reference = marker.entered_irish_grid_ref
  if (reference === undefined || reference === null) return null
  try {
    const entered = resolveIrishGridReference(reference)
    const [lat, lon] = tm65ToWgs84(...entered.coordinate)
    // Allow only floating-point differences between runtimes (about 11 µm latitude).
    if (Math.abs(lat - marker.lat) <= 1e-10 && Math.abs(lon - marker.lon) <= 1e-10) {
      const [easting, northing] = wgs84ToITM(marker.lat, marker.lon)
      if (Math.round(easting) === marker.irish_grid_e && Math.round(northing) === marker.irish_grid_n) {
        return entered.reference
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
  return null
}

/**
 * Formats a persisted marker's Irish Grid reference for display without throwing.
 *
 * Reopening an existing marker must never fail. A marker persisted before Irish-bounds
 * validation existed (or any future out-of-bounds record) is shown with an explicit
 * "Outside Ireland" label rather than crashing the edit dialog.
 */
function describeIrishGridRef(lat: number, lon: number): string {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return 'Invalid'
  if (!isWithinIreland(lat, lon)) {
    return 'Outside Ireland'
  }

  return formatIrishGridReference(...wgs84ToTM65(lat, lon))
}

function normalizeOptionalText(value: string): string | null {
  const normalized = value.trim()
  return normalized === '' ? null : normalized
}

function formatTreatmentUpdatePrefix(timestamp: Date, updatedBy: string): string {
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error('Treatment update timestamp is invalid.')
  }

  const dateTime = `${timestamp.getFullYear()}-${padDatePart(timestamp.getMonth() + 1)}-${padDatePart(timestamp.getDate())} ${padDatePart(timestamp.getHours())}:${padDatePart(timestamp.getMinutes())}`
  const author = updatedBy.trim()

  return author === '' ? `[${dateTime}] ` : `[${dateTime}] ${author}: `
}

function padDatePart(value: number): string {
  return value.toString().padStart(2, '0')
}

function normalizeConfidence(value: ConfidenceLevel | ''): number | null {
  return value === '' ? null : toConfidenceScore(value)
}

function normalizeLabelSize(value: string): number {
  const labelSize = Number(value)
  if (!Number.isFinite(labelSize) || labelSize < 8 || labelSize > 28) {
    throw new Error('Marker label size must be between 8 and 28.')
  }

  return Math.round(labelSize)
}

function normalizeCoordinatorIds(value: string): string {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .join(', ')
}

function readFileName(path: string): string {
  const normalizedPath = path.replace(/\\/g, '/')
  const segments = normalizedPath.split('/')
  return segments[segments.length - 1] ?? path
}
