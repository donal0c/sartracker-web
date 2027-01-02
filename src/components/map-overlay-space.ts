import { useCallback, type RefCallback, type RefObject } from 'react'

/** Height of the map warning stack at the bottom right, read by Map Tools (DON-369). */
export const MAP_ALERTS_HEIGHT_VAR = '--sar-map-alerts-height'
/** Room the GPX coverage notice takes above the map scale, read by Map Tools (DON-369). */
export const GPX_NOTICE_RESERVE_VAR = '--sar-gpx-notice-reserve'

/**
 * Publishes an overlay's live height as a CSS variable on its map container, so
 * Map Tools can stop above it instead of being drawn over it, or over it.
 * `format` turns the measured pixels into the variable's value, and must not
 * change between renders. Put the returned ref on the overlay; it also keeps
 * `ref` current. The overlay is measured when it appears, when it moves between
 * the map and the mission card, even if its owner does not render then, and when
 * its size changes. An ordinary render never measures it: the map renders on
 * every pointer move.
 */
export function usePublishMapOverlayHeight<T extends HTMLElement>(
  ref: RefObject<T | null>,
  variable: string,
  format: (heightPx: number) => string = formatPixels,
): RefCallback<T> {
  return useCallback((element: T) => {
    ref.current = element
    const stop = publishHeight(element, variable, format)
    return () => {
      stop()
      ref.current = null
    }
  }, [ref, variable, format])
}

const formatPixels = (heightPx: number) => `${heightPx}px`

/** Keeps the variable equal to the element's height until the returned function is called. */
function publishHeight(element: HTMLElement, variable: string, format: (heightPx: number) => string): () => void {
  const scope = element.parentElement
  if (scope === null) return () => undefined
  let current: string | null = null
  const publish = () => {
    const next = format(element.getBoundingClientRect().height)
    if (next === current) return
    current = next
    scope.style.setProperty(variable, next)
  }
  publish()
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(publish)
  observer?.observe(element)
  return () => {
    observer?.disconnect()
    scope.style.removeProperty(variable)
  }
}
