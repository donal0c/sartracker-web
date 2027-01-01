import type { ExpressionSpecification } from 'maplibre-gl'

import type {
  Drawing,
  DrawingType,
  HelicopterSlotKey,
  MarkerType,
} from '../../infrastructure/mission-store/tauri-mission-store'

/** Builds the coverage-only device/period omission filter; live layers never consume it. */
export function buildCoverageLayerFilter(
  omittedDeviceIds: readonly string[],
  omittedPeriodKeys: readonly string[],
  days: readonly import('../outings/search-day-filter').DayOmission[] = [],
): ExpressionSpecification | null {
  const filters: ExpressionSpecification[] = []
  for (const day of days) {
    const hidden: ExpressionSpecification = ['all', ['==', ['get', 'period_kind'], 'outing'],
      ['==', ['get', 'period_id'], day.id]]
    if (day.devices !== null) hidden.push(['in', ['get', 'device_id'], ['literal', [...day.devices]]])
    filters.push(['!', hidden])
  }
  if (omittedDeviceIds.length > 0) {
    filters.push([
      '!', ['in', ['get', 'device_id'], ['literal', [...omittedDeviceIds]]],
    ])
  }
  if (omittedPeriodKeys.length > 0) {
    filters.push([
      '!',
      ['in', ['concat', ['get', 'period_kind'], '\u0000', ['get', 'period_id']],
        ['literal', [...omittedPeriodKeys]]],
    ])
  }
  if (filters.length === 0) return null
  return filters.length === 1 ? filters[0]! : ['all', ...filters]
}

export function buildTrackingLayerFilter(
  hiddenDeviceIds: readonly string[],
): ExpressionSpecification | null {
  if (hiddenDeviceIds.length === 0) {
    return null
  }

  return ['!', ['in', ['get', 'deviceId'], ['literal', [...hiddenDeviceIds]]]]
}

export function buildMarkerLayerFilter(
  markerType: MarkerType,
  visible: boolean,
  hiddenMarkerIds: readonly string[],
): ExpressionSpecification {
  if (!visible) {
    return ['==', ['get', 'markerId'], '__hidden__']
  }

  const filters: ExpressionSpecification[] = [['==', ['get', 'markerType'], markerType]]

  if (hiddenMarkerIds.length > 0) {
    filters.push(['!', ['in', ['get', 'markerId'], ['literal', [...hiddenMarkerIds]]]])
  }

  return filters.length === 1 ? filters[0]! : ['all', ...filters]
}

export function buildDrawingVisibilitySummary(
  drawings: readonly Drawing[],
  drawingTypeVisibility: Record<DrawingType, boolean>,
  hiddenDrawingIds: readonly string[],
): {
  readonly visibleCount: number
  readonly totalCount: number
} {
  const visibleCount = drawings.filter(
    (drawing) => drawingTypeVisibility[drawing.type] && !hiddenDrawingIds.includes(drawing.id),
  ).length

  return {
    visibleCount,
    totalCount: drawings.length,
  }
}

export function buildDrawingLayerFilter(
  drawingTypeVisibility: Record<DrawingType, boolean>,
  hiddenDrawingIds: readonly string[],
  featureKind: 'geometry' | 'label',
): ExpressionSpecification | null {
  const visibleTypes = (Object.entries(drawingTypeVisibility) as [DrawingType, boolean][])
    .filter(([, visible]) => visible)
    .map(([type]) => type)

  if (visibleTypes.length === 0) {
    return ['==', ['get', 'drawingId'], '__hidden__']
  }

  const filters: ExpressionSpecification[] = [
    ['==', ['get', 'featureKind'], featureKind],
    ['in', ['get', 'drawingType'], ['literal', visibleTypes]],
  ]

  if (hiddenDrawingIds.length > 0) {
    filters.push(['!', ['in', ['get', 'drawingId'], ['literal', [...hiddenDrawingIds]]]])
  }

  return filters.length === 1 ? filters[0]! : ['all', ...filters]
}

export function buildGpxLayerFilter(hiddenImportIds: readonly string[]): ExpressionSpecification | null {
  if (hiddenImportIds.length === 0) {
    return null
  }

  return ['!', ['in', ['get', 'gpxImportId'], ['literal', [...hiddenImportIds]]]]
}

export function buildHelicopterLayerFilter(
  slotVisibility: Record<HelicopterSlotKey, boolean>,
  hiddenHelicopterIds: readonly string[],
): ExpressionSpecification {
  const visibleSlots = (Object.entries(slotVisibility) as [HelicopterSlotKey, boolean][])
    .filter(([, visible]) => visible)
    .map(([slotKey]) => slotKey)

  if (visibleSlots.length === 0) {
    return ['==', ['get', 'helicopterId'], '__hidden__']
  }

  const filters: ExpressionSpecification[] = [
    ['in', ['get', 'slotKey'], ['literal', visibleSlots]],
  ]

  if (hiddenHelicopterIds.length > 0) {
    filters.push(['!', ['in', ['get', 'helicopterId'], ['literal', [...hiddenHelicopterIds]]]])
  }

  return filters.length === 1 ? filters[0]! : ['all', ...filters]
}
