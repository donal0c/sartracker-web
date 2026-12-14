import type { FeatureCollection, Point } from 'geojson'

import type { Marker } from '../../infrastructure/mission-store/tauri-mission-store'
import { getMarkerVisualSpec } from './marker-definitions'
import { defaultMarkerLabelSize } from './marker-draft'

/** Match the SVG's native width at the default size. Even at 8 the disc
 * remains over 1.5 times the width of the other 34px markers (DON-368). */
export const CASUALTY_SYMBOL_PX = 60

/** Historical display settings may predate validation. Keep the point visible. */
export function casualtyLabelSize(saved: Marker['label_size']): number {
  return typeof saved === 'number' && Number.isFinite(saved)
    ? Math.max(8, Math.min(28, saved))
    : defaultMarkerLabelSize('casualty')
}

/** Keep the label clear of the disc in pixels, converting to MapLibre ems. */
export function markerLabelOffset(type: Marker['type'], labelSize = defaultMarkerLabelSize(type)): [number, number] {
  return type === 'casualty' ? [0, (casualtyDiameter(labelSize) / 2 + 4) / labelSize] : [0, 1.1]
}

/** A gentler slope below 16 preserves prominence, and 28 gives a 78px disc. */
export function casualtyDiameter(labelSize: number): number {
  const delta = labelSize - defaultMarkerLabelSize('casualty')
  return CASUALTY_SYMBOL_PX + (delta < 0 ? delta : delta * 1.5)
}

export function createMarkerFeatureCollection(
  markers: readonly Marker[],
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: markers.map((marker) => {
      const visualSpec = getMarkerVisualSpec(marker.type)
      const saved = marker.label_size ?? defaultMarkerLabelSize(marker.type)
      const casualty = marker.type === 'casualty'
      const labelSize = casualty ? casualtyLabelSize(saved) : saved

      return {
        type: 'Feature' as const,
        geometry: {
          type: 'Point' as const,
          coordinates: [marker.lon, marker.lat] as [number, number],
        },
        properties: {
          markerId: marker.id,
          name: marker.name,
          markerType: marker.type,
          iconId: visualSpec.iconId,
          labelColor: visualSpec.labelColor,
          labelSize,
          iconScale: casualty ? casualtyDiameter(labelSize) / CASUALTY_SYMBOL_PX : 1,
          labelOffset: markerLabelOffset(marker.type, labelSize),
        },
      }
    }),
  }
}
