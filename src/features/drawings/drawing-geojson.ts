import type { Feature, FeatureCollection, GeoJsonProperties, Geometry, Point } from 'geojson'

import type { Drawing } from '../../infrastructure/mission-store/tauri-mission-store'
import {
  assertValidWgs84Coordinate,
  assertPositiveDistance,
  type LonLat,
} from './drawing-math'
import { parsePersistedDrawing } from './drawing-builders'
import type { DrawingMetadata, DrawingSketchState, DrawingTool } from './drawing-types'
import { getDrawingBearingNotice } from './drawing-bearings'

type DrawingFeatureProperties = GeoJsonProperties & {
  readonly featureKind: 'geometry' | 'label' | 'vertex'
  readonly drawingId: string
  readonly drawingType: Drawing['type']
  readonly strokeColor: string
  readonly fillColor: string
  readonly labelColor: string
  readonly label: string | null
  readonly fontSize: number
  readonly rotation: number
  readonly width: number
  readonly selected: boolean
}

const DEFAULT_DRAWING_STYLE: Record<
  Drawing['type'],
  {
    readonly strokeColor: string
    readonly fillColor: string
    readonly labelColor: string
    readonly width: number
  }
> = {
  line: {
    strokeColor: '#38BDF8',
    fillColor: '#38BDF833',
    labelColor: '#E0F2FE',
    width: 3.5,
  },
  search_area: {
    strokeColor: '#F43F5E',
    fillColor: '#F43F5E33',
    labelColor: '#FFE4E6',
    width: 3,
  },
  range_ring: {
    // Cyan reads far better than green on OpenTopoMap's green/khaki terrain.
    // LPB percentile rings keep their semantic colours via metadata; this is
    // only the manual/fallback default.
    strokeColor: '#22D3EE',
    fillColor: '#22D3EE10',
    labelColor: '#CFFAFE',
    width: 3,
  },
  bearing_line: {
    strokeColor: '#C4B5FD',
    fillColor: '#C4B5FD20',
    labelColor: '#E9D5FF',
    width: 3,
  },
  search_sector: {
    strokeColor: '#FB923C',
    fillColor: '#FB923C30',
    labelColor: '#FFEDD5',
    width: 3,
  },
  text_label: {
    strokeColor: '#E7E5E4',
    fillColor: '#E7E5E410',
    labelColor: '#FAFAF9',
    width: 1,
  },
}

export function createDrawingFeatureCollection(
  drawings: readonly Drawing[],
  selectedDrawingId: string | null,
): FeatureCollection<Geometry, DrawingFeatureProperties> {
  const features: Feature<Geometry, DrawingFeatureProperties>[] = []

  for (const drawing of drawings) {
    let parsed: ReturnType<typeof parsePersistedDrawing>
    try {
      parsed = parsePersistedDrawing(drawing)
    } catch {
      continue
    }
    if (!isValidPersistedGeometry(parsed.parsedGeometry)) {
      continue
    }
    const baseStyle = DEFAULT_DRAWING_STYLE[drawing.type]
    const isSelected = drawing.id === selectedDrawingId
    const strokeColor = drawing.color ?? baseStyle.strokeColor
    const fillColor = drawing.color === null ? baseStyle.fillColor : `${drawing.color}22`
    const width = drawing.width ?? baseStyle.width
    const label = resolveDrawingLabel(drawing, parsed.metadata)
    const labelStyle =
      parsed.metadata?.kind === 'text_label'
        ? {
            fontSize: parsed.metadata.fontSize,
            rotation: parsed.metadata.rotation,
            color: parsed.metadata.color,
          }
        : parsed.metadata?.kind === 'search_area'
          ? {
              fontSize: parsed.metadata.labelFontSize ?? 11,
              rotation: 0,
              color: parsed.metadata.fillColor ?? drawing.color ?? baseStyle.labelColor,
            }
        : {
            fontSize: 11,
            rotation: 0,
            color: baseStyle.labelColor,
          }

    if (parsed.type === 'range_ring' && parsed.parsedGeometry.type === 'MultiPolygon') {
      const metadata = isValidRangeRingMetadata(parsed.metadata) ? parsed.metadata : null
      parsed.parsedGeometry.coordinates.forEach((coordinates, index) => {
        const ringStroke = metadata?.colors[index] ?? strokeColor
        const ringLabel = metadata?.labels[index] ?? label
        const outerRing = coordinates[0] ?? []
        features.push(
          createGeometryFeature({
            drawing,
            geometry: {
              type: 'LineString',
              coordinates: outerRing,
            },
            strokeColor: ringStroke,
            fillColor: `${ringStroke}12`,
            label,
            width,
            selected: isSelected,
          }),
        )

        if (metadata !== null) {
          const radiusM = metadata.radiiM[index]
          const labelText = metadata.labels[index] ?? ringLabel
          const labelCoordinate = resolveRangeRingLabelCoordinate(outerRing, metadata.center, radiusM)
          if (labelCoordinate !== null) {
            features.push(
              createLabelFeature({
                drawing,
                coordinate: labelCoordinate,
                label: labelText,
                labelColor: ringStroke,
                fontSize: 11,
                rotation: 0,
                selected: isSelected,
              }),
            )
          }
        }
      })
      continue
    }

    if (drawing.type !== 'text_label') {
      features.push(
        createGeometryFeature({
          drawing,
          geometry: parsed.parsedGeometry,
          strokeColor,
          fillColor,
          label,
          width,
          selected: isSelected,
        }),
      )
    }

    const labelCoordinate = resolveLabelCoordinate(parsed)
    if (labelCoordinate !== null && label !== null && label.trim() !== '') {
      features.push(
        createLabelFeature({
          drawing,
          coordinate: labelCoordinate,
          label,
          labelColor: labelStyle.color,
          fontSize: labelStyle.fontSize,
          rotation: labelStyle.rotation,
          selected: isSelected,
        }),
      )
    }
  }

  return {
    type: 'FeatureCollection',
    features,
  }
}

function resolveDrawingLabel(
  drawing: Drawing,
  metadata: ReturnType<typeof parsePersistedDrawing>['metadata'],
): string | null {
  if (metadata?.kind === 'search_area' && metadata.showLabel === false) {
    return null
  }

  const notice = getDrawingBearingNotice(drawing, metadata)
  if (notice === null) return drawing.label ?? drawing.name
  if (notice.badge === 'Magnetic unavailable') return `${drawing.label ?? drawing.name} · ${notice.badge}`
  return `${notice.badge} · ${drawing.name}`
}

export function createDrawingPreviewFeatureCollection(
  sketch: DrawingSketchState,
  activeTool: DrawingTool,
): FeatureCollection<Geometry, DrawingFeatureProperties> {
  if (sketch === null || sketch.points.length === 0) {
    return emptyFeatureCollection()
  }

  if (sketch.tool === 'line') {
    return {
      type: 'FeatureCollection',
      features: [
        createPreviewFeature(
          {
            type: 'LineString',
            coordinates: sketch.points.map(toMutableCoordinate),
          },
          'line',
        ),
        ...sketch.points.map((point, index) => createPreviewVertexFeature(point, sketch.tool, index)),
      ],
    }
  }

  if (sketch.tool === 'search_area') {
    const polygonCoordinates =
      sketch.points.length >= 3
        ? [closePreviewRing(sketch.points).map(toMutableCoordinate)]
        : undefined

    return {
      type: 'FeatureCollection',
      features: [
        ...(polygonCoordinates === undefined
          ? []
          : [createPreviewFeature({ type: 'Polygon', coordinates: polygonCoordinates }, 'search_area')]),
        createPreviewFeature(
          {
            type: 'LineString',
            coordinates: sketch.points.map(toMutableCoordinate),
          },
          'search_area',
        ),
        ...sketch.points.map((point, index) =>
          createPreviewVertexFeature(point, sketch.tool, index),
        ),
      ],
    }
  }

  return activeTool === 'select' ? emptyFeatureCollection() : emptyFeatureCollection()
}

function createGeometryFeature(args: {
  readonly drawing: Drawing
  readonly geometry: Geometry
  readonly strokeColor: string
  readonly fillColor: string
  readonly label: string | null
  readonly width: number
  readonly selected: boolean
}): Feature<Geometry, DrawingFeatureProperties> {
  return {
    type: 'Feature',
    geometry: args.geometry,
    properties: {
      featureKind: 'geometry',
      drawingId: args.drawing.id,
      drawingType: args.drawing.type,
      strokeColor: args.strokeColor,
      fillColor: args.fillColor,
      labelColor: DEFAULT_DRAWING_STYLE[args.drawing.type].labelColor,
      label: args.label,
      fontSize: 11,
      rotation: 0,
      width: args.width,
      selected: args.selected,
    },
  }
}

function createLabelFeature(args: {
  readonly drawing: Drawing
  readonly coordinate: LonLat
  readonly label: string | null
  readonly labelColor: string
  readonly fontSize: number
  readonly rotation: number
  readonly selected: boolean
}): Feature<Point, DrawingFeatureProperties> {
  return {
    type: 'Feature',
    geometry: {
      type: 'Point',
      coordinates: toMutableCoordinate(args.coordinate),
    },
    properties: {
      featureKind: 'label',
      drawingId: args.drawing.id,
      drawingType: args.drawing.type,
      strokeColor: DEFAULT_DRAWING_STYLE[args.drawing.type].strokeColor,
      fillColor: DEFAULT_DRAWING_STYLE[args.drawing.type].fillColor,
      labelColor: args.labelColor,
      label: args.label,
      fontSize: args.fontSize,
      rotation: args.rotation,
      width: DEFAULT_DRAWING_STYLE[args.drawing.type].width,
      selected: args.selected,
    },
  }
}

function createPreviewFeature(
  geometry: Geometry,
  drawingType: Extract<Drawing['type'], 'line' | 'search_area'>,
): Feature<Geometry, DrawingFeatureProperties> {
  const style = DEFAULT_DRAWING_STYLE[drawingType]
  return {
    type: 'Feature',
    geometry,
    properties: {
      featureKind: 'geometry',
      drawingId: '__preview__',
      drawingType,
      strokeColor: style.strokeColor,
      fillColor: style.fillColor,
      labelColor: style.labelColor,
      label: null,
      fontSize: 11,
      rotation: 0,
      width: style.width,
      selected: false,
    },
  }
}

function createPreviewVertexFeature(
  coordinate: LonLat,
  drawingType: Extract<DrawingTool, 'line' | 'search_area'>,
  index: number,
): Feature<Point, DrawingFeatureProperties> {
  const normalizedType = drawingType === 'line' ? 'line' : 'search_area'
  const style = DEFAULT_DRAWING_STYLE[normalizedType]

  return {
    type: 'Feature',
    geometry: {
      type: 'Point',
      coordinates: toMutableCoordinate(coordinate),
    },
    properties: {
      featureKind: 'vertex',
      drawingId: `__preview_vertex_${index}`,
      drawingType: normalizedType,
      strokeColor: style.strokeColor,
      fillColor: style.fillColor,
      labelColor: style.labelColor,
      label: null,
      fontSize: 11,
      rotation: 0,
      width: style.width,
      selected: false,
    },
  }
}

/** Clockwise rings start north. Keep labels on the stored perimeter, including legacy rings. */
function resolveRangeRingLabelCoordinate(
  ring: readonly number[][],
  center: LonLat,
  radiusM: number | undefined,
): LonLat | null {
  if (radiusM === undefined) {
    return null
  }

  try {
    assertValidWgs84Coordinate(center[0], center[1], 'Ring centre')
    assertPositiveDistance(radiusM, 'radiusM', 'Ring label')
    const east = ring[Math.round((ring.length - 1) / 4)]
    return east === undefined ? null : toLonLat(east)
  } catch {
    return null
  }
}

function resolveLabelCoordinate(drawing: ReturnType<typeof parsePersistedDrawing>): LonLat | null {
  if (drawing.parsedGeometry.type === 'LineString') {
    const coordinates = drawing.parsedGeometry.coordinates.map((coordinate) => toLonLat(coordinate))
    return midpointForLine(coordinates)
  }

  if (drawing.parsedGeometry.type === 'Polygon') {
    const ring = (drawing.parsedGeometry.coordinates[0] ?? []).map((coordinate) => toLonLat(coordinate))
    return centroidOfRing(ring)
  }

  if (drawing.parsedGeometry.type === 'Point') {
    return toLonLat(drawing.parsedGeometry.coordinates)
  }

  return null
}

function midpointForLine(coordinates: readonly LonLat[]): LonLat | null {
  if (coordinates.length === 0) {
    return null
  }

  const middleIndex = Math.floor(coordinates.length / 2)
  return coordinates[middleIndex] ?? coordinates[0] ?? null
}

function centroidOfRing(coordinates: readonly LonLat[]): LonLat | null {
  if (coordinates.length === 0) {
    return null
  }

  const usable = coordinates.at(-1)?.[0] === coordinates[0]?.[0] &&
    coordinates.at(-1)?.[1] === coordinates[0]?.[1]
    ? coordinates.slice(0, -1)
    : coordinates

  if (usable.length === 0) {
    return null
  }

  const sums = usable.reduce(
    (accumulator, [lon, lat]) => ({
      lon: accumulator.lon + lon,
      lat: accumulator.lat + lat,
    }),
    { lon: 0, lat: 0 },
  )

  return [sums.lon / usable.length, sums.lat / usable.length]
}

function closePreviewRing(points: readonly LonLat[]): readonly LonLat[] {
  const first = points[0]
  if (first === undefined) {
    return points
  }

  const last = points.at(-1) ?? first
  if (last[0] === first[0] && last[1] === first[1]) {
    return points
  }

  return [...points, first]
}

function emptyFeatureCollection(): FeatureCollection<Geometry, DrawingFeatureProperties> {
  return {
    type: 'FeatureCollection',
    features: [],
  }
}

function toMutableCoordinate([lon, lat]: LonLat): [number, number] {
  return [lon, lat]
}

function toLonLat(coordinate: readonly number[]): LonLat {
  const [lon, lat] = coordinate
  if (typeof lon !== 'number' || typeof lat !== 'number') {
    throw new Error('Invalid drawing coordinate.')
  }

  assertValidWgs84Coordinate(lon, lat, 'persisted drawing geometry')

  return [lon, lat]
}

/** Returns whether a persisted GeoJSON geometry has a supported shape and safe positions. */
function isValidPersistedGeometry(geometry: unknown): geometry is Geometry {
  try {
    assertValidPersistedGeometry(geometry)
    return true
  } catch {
    return false
  }
}

/** Validates a persisted GeoJSON geometry's runtime shape and every coordinate position. */
function assertValidPersistedGeometry(geometry: unknown): asserts geometry is Geometry {
  if (!isRecord(geometry)) {
    throw new Error('Invalid persisted drawing geometry.')
  }

  switch (geometry.type) {
    case 'Point':
      assertValidCoordinateTree(geometry.coordinates, 0)
      return
    case 'MultiPoint':
    case 'LineString':
      assertValidCoordinateTree(geometry.coordinates, 1)
      return
    case 'MultiLineString':
    case 'Polygon':
      assertValidCoordinateTree(geometry.coordinates, 2)
      return
    case 'MultiPolygon':
      assertValidCoordinateTree(geometry.coordinates, 3)
      return
    case 'GeometryCollection':
      if (!Array.isArray(geometry.geometries)) {
        throw new Error('Invalid persisted geometry collection.')
      }
      geometry.geometries.forEach(assertValidPersistedGeometry)
      return
    default:
      throw new Error('Unsupported persisted drawing geometry type.')
  }
}

/** Validates a GeoJSON coordinate tree at the expected nesting depth. */
function assertValidCoordinateTree(value: unknown, depth: number): void {
  if (!Array.isArray(value)) {
    throw new Error('Invalid persisted drawing coordinate array.')
  }

  if (depth === 0) {
    const [lon, lat] = value
    if (typeof lon !== 'number' || typeof lat !== 'number') {
      throw new Error('Invalid persisted drawing coordinate position.')
    }
    assertValidWgs84Coordinate(lon, lat, 'persisted drawing geometry')
    return
  }

  value.forEach((child) => assertValidCoordinateTree(child, depth - 1))
}

/** Identifies JSON objects without trusting a persisted payload cast. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Returns whether persisted range-ring metadata has the arrays required by overlay construction. */
function isValidRangeRingMetadata(
  metadata: unknown,
): metadata is Extract<DrawingMetadata, { readonly kind: 'range_ring' }> {
  if (!isRecord(metadata) || metadata.kind !== 'range_ring') {
    return false
  }

  return (
    Array.isArray(metadata.radiiM) &&
    Array.isArray(metadata.colors) &&
    Array.isArray(metadata.labels) &&
    metadata.radiiM.every((radius: unknown) => typeof radius === 'number') &&
    metadata.colors.every((color: unknown) => typeof color === 'string') &&
    metadata.labels.every((label: unknown) => typeof label === 'string')
  )
}
