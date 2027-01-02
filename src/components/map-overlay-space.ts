import { useLayoutEffect, useRef, type RefObject } from 'react'

/** Height of the map warning stack at the bottom right, read by Map Tools (DON-369). */
export const MAP_ALERTS_HEIGHT_VAR = '--sar-map-alerts-height'
/** Room the GPX coverage notice takes above the map scale, read by Map Tools (DON-369). */
export const GPX_NOTICE_RESERVE_VAR = '--sar-gpx-notice-reserve'

/**
 * Publishes an overlay's live height as a CSS variable on its map container, so
 * Map Tools can stop above it instead of being drawn over it, or over it.
 * `format` turns the measured pixels into the variable's value. The overlay is
 * measured when it appears and when its size changes, never because its owner
 * rendered again: the map renders on every pointer move.
 */
export function usePublishMapOverlayHeight(
  ref: RefObject<HTMLElement | null>,
  variable: string,
  format: (heightPx: number) => string = (heightPx) => `${heightPx}px`,
): void {
  const published = useRef<{ readonly element: HTMLElement; readonly stop: () => void } | null>(null)
  // Runs after each render only to notice that the overlay appeared, went or moved to another container.
  useLayoutEffect(() => {
    const element = ref.current
    if (published.current?.element === element) return
    published.current?.stop()
    published.current = element === null ? null : { element, stop: publishHeight(element, variable, format) }
  })
  useLayoutEffect(() => () => {
    published.current?.stop()
    published.current = null
  }, [])
}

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
