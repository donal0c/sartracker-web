import { create } from 'zustand'

/** The two menus at the top left of the map. */
export type MapMenu = 'maps' | 'map_tools'

type MapMenuState = {
  /** The one open menu, or null. Opening one closes the other, so neither covers the other's toggle (DON-381). */
  readonly open: MapMenu | null
}

export const useMapMenuStore = create<MapMenuState>(() => ({ open: null }))

/** Opens the menu, closing the other one, or closes it if it is already open. */
export function toggleMapMenu(menu: MapMenu): void {
  useMapMenuStore.setState((state) => ({ open: state.open === menu ? null : menu }))
}

/** Closes the menu if it is the open one. */
export function closeMapMenu(menu: MapMenu): void {
  useMapMenuStore.setState((state) => (state.open === menu ? { open: null } : state))
}
