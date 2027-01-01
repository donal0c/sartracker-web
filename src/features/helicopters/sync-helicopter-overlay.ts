import { setMapFilterIfChanged } from '../map/map-style-writes'
import type maplibregl from 'maplibre-gl'
import type { ExpressionSpecification } from 'maplibre-gl'

import type {
  Helicopter,
  HelicopterSlotKey,
} from '../../infrastructure/mission-store/tauri-mission-store'
import { buildHelicopterLayerFilter } from '../layers/map-layer-filters'
import {
  createMapOverlayDataKey,
  ensureGeoJsonSource,
  ensureLayer,
  loadSvgIcon,
} from '../map/map-overlay-primitives'
import { createHelicopterFeatureCollection, helicopterIconId, SLOT_COLORS } from './helicopter-geojson'

export const HELICOPTER_SOURCE_ID = 'mission-helicopters'
export const HELICOPTER_SYMBOL_LAYER_ID = 'mission-helicopters-symbol'
export const HELICOPTER_LABEL_LAYER_ID = 'mission-helicopters-label'

/** Picks a label style for a helicopter whose heading is unknown, and keeps the usual one otherwise. */
function whenHeadingUnknown<T extends string | number>(unknown: T, known: T | ['get', string]): ExpressionSpecification {
  return ['case', ['==', ['get', 'heading'], null], unknown, known]
}

export async function syncHelicopterOverlay(
  map: maplibregl.Map,
  helicopters: readonly Helicopter[],
  slotVisibility: Record<HelicopterSlotKey, boolean>,
  hiddenHelicopterIds: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  await ensureHelicopterImages(map, signal)
  signal.throwIfAborted()
  ensureGeoJsonSource(map, HELICOPTER_SOURCE_ID, createHelicopterFeatureCollection(helicopters), {
    dataKey: createMapOverlayDataKey(['helicopters', helicopters]),
  })

  ensureLayer(map, {
    id: HELICOPTER_SYMBOL_LAYER_ID,
    type: 'symbol',
    source: HELICOPTER_SOURCE_ID,
    layout: {
      'icon-image': ['get', 'iconId'],
      'icon-size': 1,
      // An unknown heading has a round marker, so the 0 here turns nothing visible [DON-466].
      'icon-rotate': ['coalesce', ['get', 'heading'], 0],
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
  })

  ensureLayer(map, {
    id: HELICOPTER_LABEL_LAYER_ID,
    type: 'symbol',
    source: HELICOPTER_SOURCE_ID,
    layout: {
      'text-field': ['get', 'label'],
      'text-size': whenHeadingUnknown(13, 11),
      'text-font': ['Open Sans Semibold', 'Arial Unicode MS Bold'],
      'text-offset': [0, 1.2],
      'text-anchor': 'top',
      'text-allow-overlap': true,
      'text-ignore-placement': true,
    },
    paint: {
      // Coloured text on a dark edge is lost over town detail, so the warning is dark on white [DON-529].
      // Its round marker keeps the slot colour. MapLibre draws an edge of at most a quarter of the text size.
      'text-color': whenHeadingUnknown('#111827', ['get', 'color']),
      'text-halo-color': whenHeadingUnknown('#FFFFFF', '#020617'),
      'text-halo-width': whenHeadingUnknown(3, 1.4),
    },
  })

  const filter = buildHelicopterLayerFilter(slotVisibility, hiddenHelicopterIds)
  setMapFilterIfChanged(map, HELICOPTER_SYMBOL_LAYER_ID, filter)
  setMapFilterIfChanged(map, HELICOPTER_LABEL_LAYER_ID, filter)
}

async function ensureHelicopterImages(map: maplibregl.Map, signal: AbortSignal): Promise<void> {
  const icons = (Object.entries(SLOT_COLORS) as [HelicopterSlotKey, string][]).flatMap(([slotKey, color]) => [
    [helicopterIconId(slotKey, true), svgForColor(color)],
    [helicopterIconId(slotKey, false), headingUnknownSvgForColor(color)],
  ] as const)

  for (const [imageId, svg] of icons) {
    signal.throwIfAborted()
    if (map.hasImage(imageId)) {
      continue
    }

    const image = await loadSvgIcon(svg, 'Helicopter')
    signal.throwIfAborted()
    map.addImage(imageId, image)
  }
}

function svgForColor(color: string): string {
  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44">
      <path d="M22 4 L36 34 L22 28 L8 34 Z" fill="${color}" stroke="#FFFFFF" stroke-width="2.5" />
      <circle cx="22" cy="18" r="3" fill="#FFFFFF" />
    </svg>
  `
}

/** A round marker with no pointer, so it cannot be read as a direction. */
function headingUnknownSvgForColor(color: string): string {
  return `
    <svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44">
      <circle cx="22" cy="22" r="13" fill="${color}" stroke="#FFFFFF" stroke-width="2.5" />
      <circle cx="22" cy="22" r="3" fill="#FFFFFF" />
    </svg>
  `
}
