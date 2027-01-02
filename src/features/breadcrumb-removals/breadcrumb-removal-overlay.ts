import type { Feature, FeatureCollection } from 'geojson'
import type maplibregl from 'maplibre-gl'

import { createMapOverlayDataKey, ensureGeoJsonSource } from '../map/map-overlay-primitives'
import { TRACKING_DEVICE_ATTENTION_LAYER_ID, TRACKING_DEVICE_HALO_LAYER_ID, TRACKING_DEVICE_LAYER_ID } from '../tracking/sync-tracking-overlay'
import type { BreadcrumbRemovalRuntimeState } from './breadcrumb-removal-controller'

const SOURCE_ID = 'breadcrumb-removals'
const PREVIEW_LAYER_ID = 'breadcrumb-removals-preview'
/** One shape per few thousand points keeps a large preview quick to draw. */
const POINTS_PER_FEATURE = 2_048

export type BreadcrumbRemovalHighlights = Pick<BreadcrumbRemovalRuntimeState, 'record' | 'preview' | 'draft' | 'showRemoved'>

/** Splits a long list of places into map features of one kind. */
function pointFeatures(kind: 'preview' | 'removed', xy: Float64Array): Feature[] {
  const features: Feature[] = []
  for (let start = 0; start < xy.length; start += POINTS_PER_FEATURE * 2) {
    const coordinates: [number, number][] = []
    for (let index = start; index < Math.min(xy.length, start + POINTS_PER_FEATURE * 2); index += 2) {
      coordinates.push([xy[index]!, xy[index + 1]!])
    }
    features.push({ type: 'Feature', properties: { kind }, geometry: { type: 'MultiPoint', coordinates } })
  }
  return features
}

/** What the operator is choosing, previewing or checking. Separate from every tracking layer. */
export function createBreadcrumbRemovalFeatures({ record, preview, draft, showRemoved }: BreadcrumbRemovalHighlights): FeatureCollection {
  const features: Feature[] = []
  if (showRemoved) for (const device of record?.devices ?? []) features.push(...pointFeatures('removed', device.xy))
  if (preview !== null) features.push(...pointFeatures('preview', preview.xy))
  if (draft.mode === 'points' || draft.mode === 'inside_shape') {
    const corners = draft.spots.map(({ lon, lat }): [number, number] => [lon, lat])
    if (draft.mode === 'inside_shape' && corners.length > 1) {
      features.push({
        type: 'Feature', properties: { kind: 'shape' },
        geometry: { type: 'LineString', coordinates: corners.length > 2 ? [...corners, corners[0]!] : corners },
      })
    }
    for (const at of corners) features.push({ type: 'Feature', properties: { kind: 'spot' }, geometry: { type: 'Point', coordinates: at } })
  }
  return { type: 'FeatureCollection', features }
}

/** Draws the highlights below every current position, so none is ever covered. */
export function syncBreadcrumbRemovalOverlay(map: maplibregl.Map, highlights: BreadcrumbRemovalHighlights): void {
  ensureGeoJsonSource(map, SOURCE_ID, { build: () => createBreadcrumbRemovalFeatures(highlights) }, {
    dataKey: createMapOverlayDataKey([
      'breadcrumb-removals', highlights.showRemoved ? highlights.record : null, highlights.preview,
      highlights.draft.mode, highlights.draft.spots,
    ]),
  })
  const below = [TRACKING_DEVICE_HALO_LAYER_ID, TRACKING_DEVICE_ATTENTION_LAYER_ID, TRACKING_DEVICE_LAYER_ID]
    .find(id => map.getLayer(id) !== undefined)
  if (map.getLayer(PREVIEW_LAYER_ID) !== undefined) return
  map.addLayer({
    id: 'breadcrumb-removals-removed', type: 'circle', source: SOURCE_ID, filter: ['==', ['get', 'kind'], 'removed'],
    paint: { 'circle-radius': 4, 'circle-color': '#a8a29e', 'circle-opacity': 0.35, 'circle-stroke-color': '#e7e5e4', 'circle-stroke-width': 1 },
  }, below)
  map.addLayer({
    id: 'breadcrumb-removals-shape', type: 'line', source: SOURCE_ID, filter: ['==', ['get', 'kind'], 'shape'],
    paint: { 'line-color': '#f43f5e', 'line-width': 2, 'line-dasharray': [2, 1.5] },
  }, below)
  map.addLayer({
    id: PREVIEW_LAYER_ID, type: 'circle', source: SOURCE_ID, filter: ['==', ['get', 'kind'], 'preview'],
    paint: { 'circle-radius': 5, 'circle-color': '#f43f5e', 'circle-opacity': 0.55, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.5 },
  }, below)
  map.addLayer({
    id: 'breadcrumb-removals-spot', type: 'circle', source: SOURCE_ID, filter: ['==', ['get', 'kind'], 'spot'],
    paint: { 'circle-radius': 7, 'circle-opacity': 0, 'circle-stroke-color': '#f43f5e', 'circle-stroke-width': 2 },
  }, below)
}
