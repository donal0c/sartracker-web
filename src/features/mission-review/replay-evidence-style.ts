import type maplibregl from 'maplibre-gl'

export const REPLAY_EVIDENCE_SOURCE = 'review-evidence'
export const EMPTY_REPLAY_EVIDENCE: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] }

const REPLAY_MARKER_LAYER: maplibregl.AddLayerObject = {
  id: 'review-marker-icons', type: 'symbol', source: REPLAY_EVIDENCE_SOURCE,
  filter: ['has', 'iconId'],
  layout: { 'icon-image': ['get', 'iconId'], 'icon-size': ['get', 'iconScale'], 'icon-allow-overlap': true, 'icon-ignore-placement': true },
}

const REPLAY_EVIDENCE_LAYERS: readonly maplibregl.AddLayerObject[] = [
  { id: 'review-fill', type: 'fill', source: REPLAY_EVIDENCE_SOURCE, filter: ['==', '$type', 'Polygon'],
    paint: { 'fill-color': ['coalesce', ['get', 'fillColor'], '#fbbf24'], 'fill-opacity': 0.2 } },
  { id: 'review-lines', type: 'line', source: REPLAY_EVIDENCE_SOURCE, filter: ['!=', '$type', 'Point'],
    paint: { 'line-color': ['coalesce', ['get', 'strokeColor'], '#fbbf24'], 'line-width': ['coalesce', ['get', 'width'], 3] } },
  { id: 'review-points', type: 'circle', source: REPLAY_EVIDENCE_SOURCE, filter: ['==', '$type', 'Point'],
    paint: {
      'circle-radius': ['match', ['get', 'category'], 'current', 7, 'objects', 6, 3],
      'circle-color': ['match', ['get', 'category'], 'current', '#38bdf8', 'gpx', '#c084fc', 'objects', '#fbbf24', 'breadcrumbs_removed', '#a8a29e', '#fb923c'],
      'circle-stroke-width': 1, 'circle-stroke-color': '#0c0a09',
    } },
  { id: 'review-labels', type: 'symbol', source: REPLAY_EVIDENCE_SOURCE,
    layout: {
      'text-field': ['get', 'label'],
      'text-size': ['case', ['==', ['get', 'markerType'], 'casualty'], ['get', 'labelSize'], 12],
      'text-offset': ['case', ['==', ['get', 'markerType'], 'casualty'], ['get', 'labelOffset'], ['literal', [0, 1.2]]],
      'text-anchor': ['case', ['==', ['get', 'markerType'], 'casualty'], 'top', 'center'],
      'text-allow-overlap': true,
    },
    paint: { 'text-color': '#111827', 'text-halo-color': '#ffffff', 'text-halo-width': 2 } },
]

/** Reconciles only Replay's own overlays on a style already verified by its caller. */
export function ensureReplayEvidenceLayers(map: maplibregl.Map): void {
  if (!map.getSource(REPLAY_EVIDENCE_SOURCE)) {
    map.addSource(REPLAY_EVIDENCE_SOURCE, { type: 'geojson', data: EMPTY_REPLAY_EVIDENCE })
  }
  for (const layer of REPLAY_EVIDENCE_LAYERS) {
    if (!map.getLayer(layer.id)) map.addLayer(layer)
  }
}

/** Adds the marker layer after its images are registered in the current style. */
export function ensureReplayMarkerLayer(map: maplibregl.Map): void {
  if (!map.getLayer(REPLAY_MARKER_LAYER.id)) map.addLayer(REPLAY_MARKER_LAYER)
}

/** Replay shows breadcrumbs as they were at the selected time, unless the operator asks otherwise. */
export function hiddenReplayCategories(
  hidden: readonly string[],
  view: { readonly showRemoved: boolean; readonly hideLater: boolean },
): readonly string[] {
  const none = hidden.includes('breadcrumbs')
  return [
    ...hidden,
    ...(none || !view.showRemoved ? ['breadcrumbs_removed'] : []),
    ...(none || view.hideLater ? ['breadcrumbs_removed_later'] : []),
  ]
}

/** Applies category choices to the layers present in the caller's current style. */
export function applyReplayLayerFilters(map: maplibregl.Map, hidden: readonly string[]): void {
  const visibleCategory: maplibregl.ExpressionSpecification = ['!', ['in', ['get', 'category'], ['literal', hidden]]]
  const filters: Record<string, maplibregl.ExpressionSpecification> = {
    'review-fill': ['all', ['==', ['geometry-type'], 'Polygon'], visibleCategory],
    'review-lines': ['all', ['!=', ['geometry-type'], 'Point'], visibleCategory],
    'review-points': ['all', ['==', ['geometry-type'], 'Point'], ['!=', ['get', 'featureKind'], 'label'], visibleCategory],
    'review-labels': ['all', ['==', ['geometry-type'], 'Point'], ['any', ['==', ['get', 'featureKind'], 'label'], ['has', 'iconId'], ['==', ['get', 'category'], 'current']], visibleCategory],
    'review-marker-icons': ['all', ['has', 'iconId'], visibleCategory],
  }
  for (const [id, filter] of Object.entries(filters)) {
    if (map.getLayer(id)) map.setFilter(id, filter)
  }
}

/** Gives topmost evidence first and limits inspection to existing Replay layers. */
export function replayHitLayers(map: maplibregl.Map): string[] {
  return ['review-marker-icons', ...REPLAY_EVIDENCE_LAYERS.map(({ id }) => id).reverse()]
    .filter((id) => map.getLayer(id))
}
