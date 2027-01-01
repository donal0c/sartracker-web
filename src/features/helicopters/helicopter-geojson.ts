import type { FeatureCollection, Point } from 'geojson'
import { validAircraftHeading } from '../../../shared/helicopter-record.mjs'

import type {
  Helicopter,
  HelicopterSlotKey,
} from '../../infrastructure/mission-store/tauri-mission-store'

export const SLOT_COLORS: Record<HelicopterSlotKey, string> = {
  slot_1: '#f43f5e',
  slot_2: '#34d399',
  slot_3: '#38bdf8',
  slot_4: '#d946ef',
}

/** The marker for a slot: a pointer when the heading is known, a round marker when it is not [DON-466]. */
export function helicopterIconId(slotKey: HelicopterSlotKey, headingKnown: boolean): string {
  return headingKnown ? `helicopter-${slotKey}` : `helicopter-${slotKey}-heading-unknown`
}

/** Builds the map features. An unknown heading stays unknown: it is never given a direction [DON-466]. */
export function createHelicopterFeatureCollection(
  helicopters: readonly Helicopter[],
): FeatureCollection<Point> {
  return {
    type: 'FeatureCollection',
    features: helicopters.map((helicopter) => ({
      type: 'Feature' as const,
      geometry: {
        type: 'Point' as const,
        coordinates: [helicopter.lon, helicopter.lat] as [number, number],
      },
      properties: {
        helicopterId: helicopter.id,
        slotKey: helicopter.slot_key,
        callSign: helicopter.call_sign,
        label: validAircraftHeading(helicopter.heading) ? helicopter.call_sign : `${helicopter.call_sign}\nHeading unknown`,
        heading: validAircraftHeading(helicopter.heading) ? helicopter.heading : null,
        iconId: helicopterIconId(helicopter.slot_key, validAircraftHeading(helicopter.heading)),
        color: SLOT_COLORS[helicopter.slot_key],
      },
    })),
  }
}
