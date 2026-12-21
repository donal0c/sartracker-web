const REACT_VENDOR_SEGMENTS = ['/react/', '/react-dom/', '/scheduler/']
const MAP_VENDOR_SEGMENTS = ['/maplibre-gl/']
const GEODESY_VENDOR_SEGMENTS = ['/proj4/', '/geographiclib-geodesic/']

function includesAny(id: string, segments: readonly string[]): boolean {
  return segments.some((segment) => id.includes(segment))
}

/**
 * Groups heavy vendor libraries into stable chunks so the lazy-loaded map route
 * does not collapse into one oversized artifact.
 */
export function createManualChunk(id: string): string | undefined {
  // Keep the offline coordinate tools and their only dependencies in one preloaded
  // group. Rolldown resolves shared dependencies in group-name order, so put
  // app-geodesy ahead of browser-validation, which also imports drawing math.
  if (id.endsWith('/src/features/drawings/drawing-math.ts')
    || id.endsWith('/src/features/coordinates/coordinate-tool.ts')) return 'app-geodesy'

  if (id.includes('/src/features/browser-validation/')) {
    return 'browser-validation'
  }

  if (!id.includes('/node_modules/')) {
    return undefined
  }

  if (includesAny(id, REACT_VENDOR_SEGMENTS)) {
    return 'react-vendor'
  }

  if (includesAny(id, MAP_VENDOR_SEGMENTS)) {
    return 'map-vendor'
  }

  if (includesAny(id, GEODESY_VENDOR_SEGMENTS)) {
    return 'app-geodesy'
  }

  return undefined
}
