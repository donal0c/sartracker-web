import { createContext, useSyncExternalStore } from 'react'

/**
 * The widest window on which the mission card leaves no readable, clear space
 * for the map warnings beside it: the smallest window zoomed to about 115%.
 */
const CRAMPED_WINDOW = '(max-width: 1059.98px)'

/** The mission card's own row for map warnings while a cramped window shows the card; otherwise null. */
export const MapWarningRowContext = createContext<HTMLElement | null>(null)

/** Whether the window is too narrow for map warnings beside the mission card. Follows resizing and zoom. */
export function useCrampedWindow(): boolean {
  return useSyncExternalStore(subscribe, isCramped, () => false)
}

function isCramped(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia(CRAMPED_WINDOW).matches
}

function subscribe(onChange: () => void): () => void {
  if (typeof window.matchMedia !== 'function') return () => undefined
  const query = window.matchMedia(CRAMPED_WINDOW)
  query.addEventListener('change', onChange)
  return () => query.removeEventListener('change', onChange)
}
