import type { CoordinateDisplayMode } from '../features/settings/settings-types'

export const COORDINATE_DISPLAY_MODE_STORAGE_KEY = 'sartracker.ui.coordinate-display-mode'

export function readCoordinateDisplayMode(): CoordinateDisplayMode {
  if (typeof window === 'undefined') {
    return 'wgs84_first'
  }

  try {
    const value = window.localStorage.getItem(COORDINATE_DISPLAY_MODE_STORAGE_KEY)
    return value === 'tm65_first' ? 'tm65_first' : 'wgs84_first'
  } catch {
    return 'wgs84_first'
  }
}

/** Returns false when this computer refused to store the choice. */
export function persistCoordinateDisplayMode(mode: CoordinateDisplayMode): boolean {
  if (typeof window === 'undefined') {
    return false
  }

  try {
    window.localStorage.setItem(COORDINATE_DISPLAY_MODE_STORAGE_KEY, mode)
    return true
  } catch {
    return false
  }
}
