/** Inspect the actual map layers at the middle of an isolated signal gap. Runs in the page. */
export function readTrailGap({ lon, lat }) {
  const map = window.__SARTRACKER_MAP__
  if (!map || !map.loaded()) return null
  const layers = map.getStyle().layers.filter(layer => layer.type === 'line' &&
    (layer.id.startsWith('tracking-breadcrumbs-') || layer.id.startsWith('coverage-')))
  const point = map.project([lon, lat])
  const features = map.queryRenderedFeatures([[point.x - 2, point.y - 2], [point.x + 2, point.y + 2]],
    { layers: layers.map(layer => layer.id) })
  const drawn = new Set(features.map(feature => feature.layer.id))
  const dashed = id => {
    const pattern = map.getPaintProperty(id, 'line-dasharray')
    return Array.isArray(pattern) && pattern[0] > 0 && pattern[1] > 0
  }
  return {
    live: [...drawn].some(id => id.startsWith('tracking-') && dashed(id)),
    history: [...drawn].some(id => id.startsWith('coverage-') && dashed(id)),
    solid: [...drawn].some(id => !dashed(id)),
  }
}
