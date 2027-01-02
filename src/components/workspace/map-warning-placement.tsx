import { useContext, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import { MapWarningRowContext } from './map-warning-row'

/** Puts a map warning in the mission card's row when there is one, and over the map as usual when not. */
export function MapWarningPlacement({ children }: { readonly children: ReactNode }) {
  const row = useContext(MapWarningRowContext)
  return row === null ? children : createPortal(children, row)
}
