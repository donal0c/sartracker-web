import { useEffect, useRef, useState } from 'react'

import { readAreaPolygons } from '../../shared/breadcrumb-selection.mjs'
import {
  createBreadcrumbRemovalController,
  EMPTY_BREADCRUMB_REMOVALS,
  type BreadcrumbRemovalController,
} from '../features/breadcrumb-removals/breadcrumb-removal-controller'
import { useBreadcrumbRemovalStore } from '../features/breadcrumb-removals/breadcrumb-removal-runtime'
import { useReviewFailureStore } from '../features/mission-review/review-failure-store'
import type { Drawing } from '../infrastructure/mission-store/tauri-mission-store'
import { BreadcrumbRemovalPanel } from './breadcrumb-removal-panel'

type Loaded = { readonly areas: readonly Drawing[]; readonly people: readonly { readonly id: string; readonly label: string }[] }

/**
 * Corrects breadcrumbs on a finished mission that is not locked. A preview is
 * free; the mission store then needs two admins for each change [DON-220].
 */
export function ReviewBreadcrumbRemovals({ mission, onChanged }: {
  readonly mission: { readonly id: string; readonly name: string }
  readonly onChanged: () => void
}) {
  const boundary = useBreadcrumbRemovalStore(store => store.boundary)
  const [state, setState] = useState(EMPTY_BREADCRUMB_REMOVALS)
  const [controller, setController] = useState<BreadcrumbRemovalController | null>(null)
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const refresh = () => setAttempt(count => count + 1)
  const changed = useRef(onChanged)
  useEffect(() => { changed.current = onChanged }, [onChanged])

  useEffect(() => {
    if (boundary === null) return
    let open = true
    const next = createBreadcrumbRemovalController({
      store: boundary,
      publish: value => {
        if (open) setState(value)
        // The form has gone, so Review's own failure list carries it.
        else if (value.problem !== null) useReviewFailureStore.getState().reportFailure({
          key: `breadcrumbs:${mission.id}`, kind: 'breadcrumbs', missionName: mission.name, details: [], reason: value.problem,
        })
      },
      onChanged: () => { if (open) changed.current() },
    })
    setController(next)
    void next.setMission(mission.id)
    return () => {
      open = false
      void next.setMission(null)
    }
  }, [boundary, mission.id, mission.name])

  // A refusal often means an area has changed, so read the areas again after one.
  const { problem } = state
  useEffect(() => {
    if (boundary === null) return
    let current = true
    void Promise.all([boundary.listDrawings(mission.id), boundary.listDevices(mission.id)]).then(([drawings, devices]) => {
      if (!current) return
      setLoadError(null)
      setLoaded({
        areas: drawings.filter(drawing => drawing.type === 'search_area' || drawing.type === 'search_sector'),
        people: devices.map(device => ({ id: device.device_id, label: device.name })),
      })
    }, (error: unknown) => { if (current) setLoadError(error instanceof Error ? error.message : String(error)) })
    return () => { current = false }
  }, [attempt, boundary, mission.id, problem])

  if (boundary === null || controller === null) return null
  if (loadError !== null) return <div className="sar-inline-alert p-3 text-sm" role="alert">
    <p>Search areas and people for this mission could not be read, so breadcrumbs cannot be corrected yet. {loadError}</p>
    <button className="sar-button mt-2 px-3 py-1.5" type="button" onClick={refresh}>Retry</button>
  </div>
  if (loaded === null) return <p role="status">Loading breadcrumb corrections…</p>
  return <>
    <p className="mb-2 text-xs text-stone-300" data-testid="breadcrumb-removals-closed">This search is closed. Two admins must approve each removal, and each time breadcrumbs are put back.</p>
    <BreadcrumbRemovalPanel state={state} controller={controller} canPick={false} previewPlace="sketch" onOpen={refresh} people={loaded.people}
      areas={loaded.areas.map(area => ({ id: area.id, label: area.name }))}>
      {state.preview !== null && <Sketch xy={state.preview.xy} areas={loaded.areas.filter(area => state.draft.areaIds.includes(area.id))} />}
    </BreadcrumbRemovalPanel>
  </>
}

const WIDTH = 480
const HEIGHT = 300

/** A plain drawing of the preview against its areas. Needs no map tiles or connection. */
function Sketch({ xy, areas }: { readonly xy: Float64Array; readonly areas: readonly Drawing[] }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!context) return
    const rings = areas.flatMap(area => {
      try { return readAreaPolygons(area.geometry_json, area.name).flat() } catch { return [] }
    })
    const y = (lat: number) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) * 180 / Math.PI
    let [west, south, east, north] = [Infinity, Infinity, -Infinity, -Infinity]
    const fit = (lon: number, lat: number) => {
      west = Math.min(west, lon); east = Math.max(east, lon)
      south = Math.min(south, y(lat)); north = Math.max(north, y(lat))
    }
    for (let index = 0; index < xy.length; index += 2) fit(xy[index]!, xy[index + 1]!)
    for (const ring of rings) for (const [lon, lat] of ring) fit(lon, lat)
    const scale = Math.min((WIDTH - 24) / Math.max(east - west, 1e-4), (HEIGHT - 24) / Math.max(north - south, 1e-4))
    const place = (lon: number, lat: number): [number, number] =>
      [WIDTH / 2 + (lon - (west + east) / 2) * scale, HEIGHT / 2 - (y(lat) - (south + north) / 2) * scale]
    context.fillStyle = '#0c0a09'
    context.fillRect(0, 0, WIDTH, HEIGHT)
    context.strokeStyle = '#fbbf24'
    context.lineWidth = 2
    for (const ring of rings) {
      context.beginPath()
      for (const [lon, lat] of ring) context.lineTo(...place(lon, lat))
      context.closePath()
      context.stroke()
    }
    context.fillStyle = '#f43f5e'
    // Draw each place once: a large removal has far more breadcrumbs than pixels.
    const drawn = new Uint8Array(WIDTH * HEIGHT)
    for (let index = 0; index < xy.length; index += 2) {
      const [left, top] = place(xy[index]!, xy[index + 1]!)
      const pixel = Math.floor(top) * WIDTH + Math.floor(left)
      if (drawn[pixel] === 1) continue
      drawn[pixel] = 1
      context.fillRect(left - 2, top - 2, 4, 4)
    }
  }, [areas, xy])
  return <figure className="mt-2">
    <canvas ref={canvas} width={WIDTH} height={HEIGHT} className="w-full max-w-[480px] rounded border border-stone-600" role="img"
      aria-label="Breadcrumbs that would be removed, drawn against the chosen search areas" data-testid="breadcrumb-removal-sketch" />
    <figcaption className="text-stone-300">Red: would be removed. Yellow: chosen search areas. North is up. Use Replay to see them on a map.</figcaption>
  </figure>
}
