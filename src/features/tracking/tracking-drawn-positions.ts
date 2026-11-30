import { selectNewestKnownFixes } from './newest-known-fix'
import type { TrackingSnapshot } from './tracking-types'

/** The part of a rendered map feature this check reads. */
export type DrawnTrackingFeature = {
  readonly properties: Readonly<Record<string, unknown>> | null
}

/**
 * Says whether the map's loaded tracking tiles hold only the newest fix sent
 * to the map for each person (DON-390). A tile can read loaded while it still
 * holds a fix the app has since replaced; the map-not-updating alarm must not
 * clear on such a tile.
 *
 * People outside the loaded tiles are not checked: they are not drawn, so
 * nothing stale of theirs is shown.
 *
 * @param drawn device features from the loaded tiles (`querySourceFeatures`)
 * @param sent the snapshot last sent to the map's tracking source
 * @returns true when no drawn device shows a superseded or removed fix
 */
export function drawnTrackingPositionsAreCurrent(
  drawn: readonly DrawnTrackingFeature[],
  sent: TrackingSnapshot,
): boolean {
  const newestByDevice = new Map(
    selectNewestKnownFixes(sent.positions, sent.breadcrumbs)
      .map((fix) => [fix.device_id, fix.id] as const),
  )
  return drawn.every((feature) => {
    const properties = feature.properties
    if (properties === null || properties.featureKind !== 'device') return true
    const expected = newestByDevice.get(String(properties.deviceId))
    return expected !== undefined && String(properties.sourcePositionId) === expected
  })
}
