import { useIrishGrid } from '../features/map/irish-grid-display'

/** One shared display switch, separate from mission layers and saved coordinates. */
export function IrishGridToggle() {
  const enabled = useIrishGrid(state => state.enabled)
  return <label className="flex items-center gap-2 text-xs font-bold text-stone-100">
    <input type="checkbox" className="h-4 w-4" data-testid="irish-grid-toggle" checked={enabled}
      onChange={event => useIrishGrid.setState({enabled: event.target.checked})} />
    Irish Grid · 1 km (offline)
  </label>
}
