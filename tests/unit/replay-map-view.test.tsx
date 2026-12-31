import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OperationalShellErrorBoundary } from '../../src/components/operational-shell-error-boundary'
import type { ReplayMapState } from '../../src/features/mission-review/load-replay-map'
import { ReplayMapView } from '../../src/features/mission-review/replay-map-view'
import { BASEMAP_STORAGE_KEY } from '../../src/lib/map-preferences'
import { recordDiscoveryTile, resetDiscoveryTiles } from '../../src/features/map/discovery-notice'
import {
  DEFAULT_APP_SETTINGS,
  type AppSettings,
  type OfficialMapPackageSettings,
} from '../../src/features/settings/settings-types'

type MapEvent = Record<string, unknown>
type ModelStyle = {
  sources: Record<string, object>
  layers: Array<{ id: string; type: string }>
}
type ModelMap = {
  style: ModelStyle | null
  snapshot: ModelStyle | null
  lose(): void
  restore(): void
  emit(name: string, event?: MapEvent): void
  listenerCount(name: string): number
}

const fake = vi.hoisted(() => ({
  map: null as ModelMap | null,
  addImage: vi.fn(),
  createObjectURL: vi.fn(),
  removeMap: vi.fn(),
  setData: vi.fn(),
  fitBounds: vi.fn(),
  repaint: vi.fn(),
  replaceStyleError: null as Error | null,
  rasterTilesLoaded: true,
  workerLoaded: true,
  evidenceTilesLoaded: true,
  setFilter: vi.fn(), queryRenderedFeatures: vi.fn<() => { properties: Record<string, string> }[]>(() => []),
  notice: vi.fn(() => ({ remove: vi.fn() })),
  diagnostic: vi.fn(),
  decode: vi.fn(async () => ({})),
  createRasterStyle: vi.fn<(id: string) => ModelStyle>(() => ({
    sources: { basemap: {} }, layers: [{ id: 'basemap-layer', type: 'raster' }],
  })),
  loadAppSettings: vi.fn<() => Promise<AppSettings>>(),
  registerOfficialMapProtocol: vi.fn(() => () => undefined),
}))
vi.mock('../../src/infrastructure/settings-store/tauri-settings-store', () => ({ loadAppSettings: fake.loadAppSettings }))
vi.mock('../../src/features/map/official-map-protocol', () => ({ registerOfficialMapProtocol: fake.registerOfficialMapProtocol }))
vi.mock('../../src/features/map/map-notice-popup', () => ({ openMapNotice: fake.notice }))
vi.mock('../../src/features/diagnostics/diagnostic-event-log', () => ({ recordDiagnosticEvent: fake.diagnostic }))
vi.mock('../../src/features/runtime/runtime-fault-reload', () => ({ reloadRuntimeFaultShell: vi.fn() }))
vi.mock('../../src/features/map/map-overlay-primitives', () => ({ loadSvgIcon: fake.decode }))
vi.mock('../../src/features/map/map-style', () => ({ createRasterStyle: fake.createRasterStyle }))
vi.mock('maplibre-gl', () => ({ default: {
  Map: class implements ModelMap {
    style: ModelStyle | null
    snapshot: ModelStyle | null = null
    private readonly handlers = new Map<string, Array<(event: MapEvent) => void>>()
    private readonly images = new Set<string>()
    constructor({ style }: { style: ModelStyle }) {
      this.style = style
      fake.map = this
    }
    on(name: string, handler: (event: MapEvent) => void) {
      this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler])
    }
    off(name: string, handler: (event: MapEvent) => void) {
      this.handlers.set(name, (this.handlers.get(name) ?? []).filter(fn => fn !== handler))
    }
    getBounds() { return { getWest: () => 1, getEast: () => 10, getNorth: () => -1, getSouth: () => -10 } }
    getZoom() { return 1 }
    isMoving() { return false }
    emit(name: string, event: MapEvent = {}) { this.handlers.get(name)?.forEach((handler) => handler(event)) }
    listenerCount(name: string) { return this.handlers.get(name)?.length ?? 0 }
    lose() {
      this.snapshot = this.style
      this.style = null
      this.emit('webglcontextlost')
    }
    restore() {
      this.style = this.snapshot
      this.emit('styledataloading')
      this.emit('webglcontextrestored')
      this.emit('style.load')
    }
    setStyle(style: ModelStyle) {
      if (fake.replaceStyleError) throw fake.replaceStyleError
      this.style = style
      this.images.clear()
      this.emit('styledataloading')
    }
    getStyle() { return this.style }
    addControl() {}
    fitBounds = fake.fitBounds
    remove() { fake.removeMap() }
    addSource(id: string) {
      if (id in this.style!.sources) throw new Error(`Source "${id}" already exists.`)
      this.style!.sources[id] = { setData: fake.setData, loaded: () => fake.workerLoaded }
    }
    addLayer(layer: { id: string; type: string }) {
      if (this.getLayer(layer.id)) throw new Error(`Layer "${layer.id}" already exists.`)
      this.style!.layers.push(layer)
    }
    getSource(id: string) { return this.style!.sources[id] }
    isSourceLoaded(id: string) {
      return this.getSource(id) !== undefined && (id === 'basemap' ? fake.rasterTilesLoaded : fake.evidenceTilesLoaded)
    }
    loaded() { return fake.rasterTilesLoaded && fake.evidenceTilesLoaded }
    getLayer(id: string) { return this.style!.layers.find((layer) => layer.id === id) }
    setFilter(id: string, filter: unknown) {
      if (!this.getLayer(id)) throw new Error(`Missing layer "${id}".`)
      fake.setFilter(id, filter)
    }
    hasImage(id: string) { if (!this.style) throw new Error('Missing style'); return this.images.has(id) }
    addImage(id: string) {
      if (!this.style) {
        this.setStyle({ sources: {}, layers: [] })
        this.emit('style.load')
      }
      this.images.add(id)
      fake.addImage(id)
    }
    queryRenderedFeatures = fake.queryRenderedFeatures
    triggerRepaint = fake.repaint
  }, NavigationControl: class {},
} }))
let cleanup: (() => void) | undefined
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  fake.replaceStyleError = null
  fake.rasterTilesLoaded = true
  fake.workerLoaded = true
  fake.evidenceTilesLoaded = true
  window.localStorage.clear()
  fake.loadAppSettings.mockResolvedValue(DEFAULT_APP_SETTINGS)
  let urlId = 0
  fake.createObjectURL.mockImplementation(() => `blob:replay-${++urlId}`)
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { return fake.createObjectURL(blob) }
    static revokeObjectURL() {}
  })
})
afterEach(() => {
  resetDiscoveryTiles()
  cleanup?.()
  fake.map = null
  fake.decode.mockReset()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const loading: ReplayMapState = { status: 'loading', data: null, loaded: 0, total: 1, message: 'Loading' }
const loaded: ReplayMapState = {
  status: 'ready', data: { blob: new Blob(['{}']), bounds: null, limitations: [] },
  loaded: 1, total: 1, message: 'Evidence read',
}

/** Emits an event from the current Replay map. */
function emit(name: string, event?: MapEvent) {
  fake.map!.emit(name, event)
}

/** Settings holding one Discovery package in the given verified state. */
function settingsWithDiscovery(status: OfficialMapPackageSettings['status']): AppSettings {
  return {
    ...DEFAULT_APP_SETTINGS,
    officialMaps: {
      ...DEFAULT_APP_SETTINGS.officialMaps,
      packages: [{
        id: 'package-1', sourceType: 'mbtiles', mapId: 'official_discovery_topo',
        packagePath: '/maps/discovery.mbtiles', status, bounds: null, minZoom: 6, maxZoom: 16,
        tileCount: 100, tileFormat: 'png', createdAt: '', verifiedAt: '', message: '',
      }],
    },
  }
}

/** Mounts the Replay view inside the actual mission-screen error boundary. */
async function mount(renderStyle = true) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  cleanup = () => { act(() => root.unmount()); host.remove() }
  const render = async (evidence: ReplayMapState) => {
    await act(async () => root.render(
      <OperationalShellErrorBoundary><ReplayMapView evidence={evidence} /></OperationalShellErrorBoundary>,
    ))
  }
  await render(loading)
  if (renderStyle) {
    await act(async () => emit('style.load'))
    act(() => emit('render'))
    act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  }
  return { host, render }
}

it('distinguishes a retired point during refresh from unavailable details after loading [DON-431]', async () => {
  const { render } = await mount()
  await render(loaded)
  act(() => emit('render'))
  const click = () => act(() => emit('click', { point: { x: 10, y: 10 }, lngLat: [-9, 52] }))
  fake.queryRenderedFeatures.mockReturnValueOnce([{ properties: { batch: 'retired' } }])
  click()
  expect(fake.queryRenderedFeatures).not.toHaveBeenCalled()
  expect(fake.notice).toHaveBeenLastCalledWith(fake.map, [-9, 52], expect.stringContaining('Click the point again'))
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  click()
  expect(fake.notice).toHaveBeenLastCalledWith(fake.map, [-9, 52], expect.stringContaining('Re-seek'))
})

it('marks a map with evidence warnings differently from an ordinary loaded map [audit P3]', async () => {
  const { host, render } = await mount()
  await render(loaded)
  const status = () => host.querySelector('[data-testid="mission-replay-map"] > p')!
  expect(status().className).not.toContain('text-amber-200')
  await render({ ...loaded, status: 'partial', message: 'The mission record changed while this map was loading.' })
  expect(status().textContent).toContain('changed while this map was loading')
  expect(status().className).toContain('text-amber-200')
})

it('clears a transient basemap failure when that source finishes loading', async () => {
  const { host } = await mount()
  act(() => emit('error', { sourceId: 'basemap', tile: { tileID: { key: 'failed-tile' } }, error: new Error('503') }))
  expect(host.textContent).toContain('Basemap')
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: true, sourceDataType: 'idle' }))
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: true, tile: { state: 'loaded', tileID: { key: 'other-tile' } } }))
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: false, tile: { state: 'loaded', tileID: { key: 'failed-tile' } } }))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

const evidenceSource = { sourceId: 'review-evidence' }
const content = { ...evidenceSource, sourceDataType: 'content', isSourceLoaded: false }
/** Deliver a click between two independently controlled render frames. */
function clickEvidence() {
  act(() => emit('click', { point: { x: 10, y: 10 }, lngLat: [-9, 52] }))
}

it('blocks clicks before submission and after a replacement worker fails [DON-450]', async () => {
  const { render } = await mount(false)
  await act(async () => emit('style.load'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).not.toHaveBeenCalled()
  act(() => emit('render'))
  act(() => emit('sourcedata', content))
  await render(loaded)
  act(() => emit('render'))
  act(() => emit('error', evidenceSource))
  act(() => emit('sourcedata', { ...evidenceSource, tile: { state: 'loaded', tileID: { key: 'old' } }, isSourceLoaded: true }))
  act(() => emit('render'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).not.toHaveBeenCalled()
  expect(fake.notice).toHaveBeenLastCalledWith(fake.map, [-9, 52], expect.stringContaining('Re-seek'))
})

it('ignores a revoked worker before the next submission and clears a real warning only on settlement [DON-450]', async () => {
  const { host, render } = await mount()
  await render(loaded)
  act(() => emit('error', evidenceSource))
  expect(host.querySelector('[role="alert"]')).toBeNull()
  act(() => emit('render'))
  act(() => emit('error', evidenceSource))
  await render(loading)
  act(() => emit('render'))
  fake.rasterTilesLoaded = false
  fake.evidenceTilesLoaded = false
  act(() => emit('sourcedata', content))
  act(() => emit('render'))
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  fake.evidenceTilesLoaded = true
  act(() => emit('render'))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('keeps failed tiles distinct through sibling success and idle, then recovers each [DON-450]', async () => {
  const { host } = await mount()
  const tile = (key: string, state = 'loaded') => ({ ...evidenceSource, tile: { tileID: { key }, state }, isSourceLoaded: true })
  for (const key of ['a', 'b']) act(() => emit('error', tile(key, 'errored')))
  fake.evidenceTilesLoaded = false
  clickEvidence()
  expect(fake.notice).toHaveBeenLastCalledWith(fake.map, [-9, 52], expect.stringContaining('Re-seek'))
  fake.evidenceTilesLoaded = true
  act(() => emit('sourcedata', tile('a')))
  act(() => emit('sourcedata', { ...content, isSourceLoaded: true }))
  act(() => emit('sourcedata', { ...evidenceSource, sourceDataType: 'idle', isSourceLoaded: true }))
  act(() => emit('render'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).not.toHaveBeenCalled()
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  act(() => emit('sourcedata', tile('b')))
  act(() => emit('render'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).toHaveBeenCalledOnce()
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('blocks the pre-reload frame and the subsequent tile rebuild [DON-450]', async () => {
  const { host } = await mount()
  act(() => host.querySelector('input')!.click())
  act(() => emit('render'))
  clickEvidence()
  fake.evidenceTilesLoaded = false
  act(() => emit('render'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).not.toHaveBeenCalled()
  fake.evidenceTilesLoaded = true
  act(() => emit('render'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).toHaveBeenCalledOnce()
})

it('wakes queued filters on an evidence failure outside recovery [DON-450]', async () => {
  const { host } = await mount()
  fake.evidenceTilesLoaded = false
  act(() => host.querySelector('input')!.click())
  act(() => emit('render'))
  fake.repaint.mockClear()
  fake.setFilter.mockClear()
  fake.evidenceTilesLoaded = true
  act(() => emit('error', evidenceSource))
  expect(fake.repaint).toHaveBeenCalledOnce()
  act(() => emit('render'))
  expect(fake.setFilter).toHaveBeenCalledTimes(5)
  clickEvidence()
  expect(fake.notice).toHaveBeenLastCalledWith(fake.map, [-9, 52], expect.stringContaining('Re-seek'))
})

it('does not submit data after the initial layer filters throw [DON-450]', async () => {
  const { host } = await mount(false)
  fake.setFilter.mockImplementationOnce(() => { throw new Error('Initial filters failed') })
  await act(async () => emit('style.load'))
  act(() => emit('render'))
  expect(fake.setData).not.toHaveBeenCalled()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Replay evidence')
  expect(fake.diagnostic).toHaveBeenCalledOnce()
})

it.each(['setData', 'fitBounds', 'setFilter'] as const)('fails visibly on synchronous %s failure despite late content [DON-450]', async (method) => {
  const { host, render } = await mount()
  fake[method].mockImplementationOnce(() => { throw new Error(method) })
  if (method === 'setFilter') act(() => host.querySelector('input')!.click())
  else await render({ ...loaded, data: { ...loaded.data!, bounds: [-9, 52, -8, 53] } })
  act(() => emit('render'))
  act(() => emit('sourcedata', { ...content, isSourceLoaded: true }))
  act(() => emit('render'))
  clickEvidence()
  expect(fake.queryRenderedFeatures).not.toHaveBeenCalled()
  expect(fake.diagnostic).toHaveBeenCalledWith(expect.objectContaining({ fields: { reason: method } }))
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
})

it('does not clear an evidence error because an unrelated tile loaded', async () => {
  const { host } = await mount()
  act(() => emit('error', { sourceId: 'review-evidence', error: new Error('bad geometry') }))
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: true, tile: { state: 'loaded' } }))
  expect(host.querySelector('[role="alert"]')).not.toBeNull()
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('shows one basemap warning while retaining each failed tile until its own recovery', async () => {
  const { host } = await mount()
  for (const key of ['a', 'b']) {
    act(() => emit('error', { sourceId: 'basemap', tile: { tileID: { key } } }))
  }
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: false, tile: { state: 'loaded', tileID: { key: 'a' } } }))
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: true, tile: { state: 'loaded', tileID: { key: 'b' } } }))
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0)
})

it('waits for the style frame and coalesces changes while evidence tiles load [DON-450]', async () => {
  const { host, render } = await mount(false)
  await render(loaded)
  await act(async () => emit('style.load'))
  expect(fake.setData).not.toHaveBeenCalled()
  act(() => emit('render'))
  expect(fake.setData).toHaveBeenCalledExactlyOnceWith('blob:replay-1')
  fake.setFilter.mockClear()
  fake.evidenceTilesLoaded = false
  fake.rasterTilesLoaded = false
  const boxes = host.querySelectorAll('input')
  act(() => boxes[0]!.click())
  act(() => emit('render'))
  act(() => boxes[1]!.click())
  act(() => emit('render'))
  expect(fake.setFilter).not.toHaveBeenCalled()
  fake.evidenceTilesLoaded = true
  act(() => emit('render'))
  expect(fake.setFilter).toHaveBeenCalledTimes(5)
  expect(fake.setFilter).toHaveBeenCalledWith('review-points',
    expect.arrayContaining([['!', ['in', ['get', 'category'], ['literal', ['breadcrumbs', 'current']]]]]))
})

it('submits only the latest selection if two seeks arrive before the next frame [DON-450]', async () => {
  const { render } = await mount()
  fake.setData.mockClear()
  await render({ ...loaded, data: { blob: new Blob(['old']), bounds: null, limitations: [] } })
  await render(loaded)
  act(() => emit('render'))
  act(() => emit('render'))
  expect(fake.setData).toHaveBeenCalledExactlyOnceWith('blob:replay-2')
  expect(fake.createObjectURL).toHaveBeenLastCalledWith(loaded.data!.blob)
})

it('reports a failed symbol index without picking an underlying point, then accepts the next marker click [DON-450]', async () => {
  await mount()
  const click = () => act(() => emit('click', { point: { x: 10, y: 10 }, lngLat: [-9, 52] }))
  fake.queryRenderedFeatures.mockImplementationOnce(() => { throw new Error("Out of bounds. Index requested n=0 can't be >= this._numberToString.length 0") })
  click()
  expect(fake.queryRenderedFeatures).toHaveBeenCalledOnce()
  expect(fake.diagnostic).toHaveBeenCalledWith(expect.objectContaining({
    event: 'replay_map_render_failed', fields: { reason: expect.stringContaining('Out of bounds') },
  }))
  expect(fake.notice).toHaveBeenCalledWith(fake.map, [-9, 52], expect.stringContaining('Re-seek'))
  fake.queryRenderedFeatures.mockReturnValueOnce([{ properties: { label: 'Boot Print' } }, { properties: { label: 'Team A' } }])
  click()
  expect(fake.notice).toHaveBeenLastCalledWith(fake.map, [-9, 52], expect.stringContaining('Boot Print'))
})

it('uses one point filter and includes rendered symbols and labels in click inspection', async () => {
  await mount()
  expect(fake.setFilter.mock.calls.filter(([id]) => id === 'review-points')).toHaveLength(1)
  act(() => emit('click', { point: { x: 10, y: 10 } }))
  expect(fake.queryRenderedFeatures).toHaveBeenCalledWith({ x: 10, y: 10 }, {
    layers: expect.arrayContaining(['review-marker-icons', 'review-labels']),
  })
})

it('replays over Discovery when the operator chose it and its offline package is ready [DON-314]', async () => {
  window.localStorage.setItem(BASEMAP_STORAGE_KEY, 'official_discovery_topo')
  fake.loadAppSettings.mockResolvedValue(settingsWithDiscovery('ready'))

  const { host } = await mount()

  expect(fake.createRasterStyle).toHaveBeenCalledWith('official_discovery_topo')
  expect(fake.createRasterStyle).not.toHaveBeenCalledWith('opentopomap')
  expect(fake.registerOfficialMapProtocol).toHaveBeenCalled()
  expect(host.querySelector('[data-testid="mission-replay-map-canvas"]')?.getAttribute('data-basemap-id'))
    .toBe('official_discovery_topo')
  expect(host.textContent).not.toContain('unavailable')
  recordDiscoveryTile('sartracker-official-map://tile/official_discovery_topo/2/2/2.png', { sourceZoom: 1 })
  await act(async () => {
    emit('moveend')
    await new Promise(resolve => requestAnimationFrame(resolve))
  })
  expect(host.querySelector('[data-testid="discovery-detail-notice"]')?.textContent).toContain('Enlarged from z1')
})

it('replays over the online default with the visible reason when the Discovery package is missing [DON-314]', async () => {
  window.localStorage.setItem(BASEMAP_STORAGE_KEY, 'official_discovery_topo')
  fake.loadAppSettings.mockResolvedValue(settingsWithDiscovery('missing'))

  const { host } = await mount()

  expect(fake.createRasterStyle).toHaveBeenCalledWith('opentopomap')
  expect(host.textContent).toContain('Discovery')
  expect(host.textContent).toContain('its offline package cannot be found')
  expect(window.localStorage.getItem(BASEMAP_STORAGE_KEY)).toBe('official_discovery_topo')
})

it('keeps an online basemap choice without waiting on map settings [DON-314]', async () => {
  window.localStorage.setItem(BASEMAP_STORAGE_KEY, 'esri_topo')

  await mount()

  expect(fake.createRasterStyle).toHaveBeenCalledWith('esri_topo')
  expect(fake.loadAppSettings).not.toHaveBeenCalled()
})

/** Checks the operator still has a mission screen and can see why Replay is blank. */
function expectUnavailable(host: HTMLElement) {
  expect(host.querySelector('[data-testid="operational-shell-fault"]')).toBeNull()
  expect(host.querySelector('[data-testid="mission-replay-map"]')).not.toBeNull()
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Replay map unavailable')
}

it('retains evidence that arrives while Replay has no style [DON-388]', async () => {
  const { host, render } = await mount()
  const map = fake.map!
  fake.setData.mockClear()

  act(() => map.lose())
  await render({ ...loaded, data: { blob: new Blob(['old']), bounds: null, limitations: [] } })
  await render(loaded)

  expectUnavailable(host)
  expect(fake.setData).not.toHaveBeenCalled()
  expect(fake.createObjectURL).not.toHaveBeenCalled()
  await act(async () => map.restore())
  act(() => emit('render'))
  expect(fake.setData).toHaveBeenLastCalledWith('blob:replay-1')
  expect(fake.createObjectURL).toHaveBeenCalledWith(loaded.data!.blob)
})

it('waits for the evidence source when a replacement style is still loading [DON-388]', async () => {
  const { host, render } = await mount()
  const map = fake.map!
  fake.setData.mockClear()

  act(() => map.lose())
  map.style = { sources: { basemap: {} }, layers: [] }
  await render(loaded)

  expectUnavailable(host)
  expect(fake.setData).not.toHaveBeenCalled()
})

it('remembers a layer toggle made while the style is absent [DON-388]', async () => {
  const { host } = await mount()
  const map = fake.map!
  fake.setFilter.mockClear()

  act(() => map.lose())
  const breadcrumbs = host.querySelector('input')!
  act(() => breadcrumbs.click())

  expectUnavailable(host)
  expect(fake.setFilter).not.toHaveBeenCalled()
  await act(async () => map.restore())
  expect(breadcrumbs.checked).toBe(false)
  expect(fake.setFilter).toHaveBeenCalledWith(
    'review-points',
    expect.arrayContaining([['!', ['in', ['get', 'category'], ['literal', ['breadcrumbs']]]]]),
  )
})

it('discards an in-flight marker decode when its style disappears [DON-388]', async () => {
  let releaseDecode!: () => void
  fake.decode.mockImplementationOnce(() => new Promise((resolve) => { releaseDecode = () => resolve({}) }))
  const { host } = await mount()
  const map = fake.map!
  expect(releaseDecode).toBeTypeOf('function')

  act(() => map.lose())
  await act(async () => releaseDecode())

  expect(map.style).toBeNull()
  expect(fake.addImage).not.toHaveBeenCalled()
  expectUnavailable(host)
  await act(async () => map.restore())
  expect(fake.addImage).toHaveBeenCalledTimes(4)
  expect(map.style?.sources.basemap).toBeDefined()
  expect(map.style?.layers.filter(({ id }) => id === 'review-marker-icons')).toHaveLength(1)
})

it('rebuilds a restored snapshot once and waits for both raster and current evidence [DON-388]', async () => {
  const { host, render } = await mount()
  const map = fake.map!
  await render(loaded)
  act(() => map.lose())
  expect(map.snapshot?.sources['review-evidence']).toBeDefined()

  await act(async () => map.restore())

  expectUnavailable(host)
  expect(map.style?.sources.basemap).toBeDefined()
  expect(map.style?.sources['review-evidence']).toBeDefined()
  expect(map.style?.layers.filter(({ id }) => id === 'review-points')).toHaveLength(1)
  expect(map.listenerCount('click')).toBe(1)
  act(() => emit('render'))
  expect(fake.setData).toHaveBeenLastCalledWith('blob:replay-2')
  fake.workerLoaded = false
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: false, sourceDataType: 'content' }))
  act(() => emit('sourcedata', { sourceId: 'basemap', isSourceLoaded: true, sourceDataType: 'idle' }))
  act(() => emit('render'))
  expectUnavailable(host)
  act(() => emit('sourcedata', { sourceId: 'basemap', tile: { state: 'loaded' } }))
  act(() => emit('render'))
  expectUnavailable(host)
  fake.workerLoaded = true
  fake.evidenceTilesLoaded = false
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: false, sourceDataType: 'content' }))
  act(() => emit('render'))
  expectUnavailable(host)
  fake.evidenceTilesLoaded = true
  act(() => emit('render'))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('allows a Replay-only retry when the first style had no snapshot to restore [DON-388]', async () => {
  const { host, render } = await mount(false)
  const lostMap = fake.map!
  act(() => lostMap.lose())
  await render(loaded)
  act(() => host.querySelector('input')!.click())

  expectUnavailable(host)
  expect(fake.removeMap).toHaveBeenCalledTimes(1)
  act(() => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Retry Replay map')!.click())
  expect(fake.map).not.toBe(lostMap)
  await act(async () => emit('style.load'))
  act(() => emit('sourcedata', { sourceId: 'basemap', tile: { state: 'loaded' } }))
  act(() => emit('render'))
  expectUnavailable(host)
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  act(() => emit('render'))

  expect(host.querySelector('[role="alert"]')).toBeNull()
  expect(host.querySelector('input')?.checked).toBe(false)
  expect(fake.createObjectURL).toHaveBeenCalledWith(loaded.data!.blob)
})

/** Rebuilds the map through the same recovery entry point the operator uses. */
async function recoverThrough(host: HTMLElement, entry: 'restore' | 'retry') {
  const lostMap = fake.map!
  act(() => lostMap.lose())
  if (entry === 'restore') {
    await act(async () => lostMap.restore())
  } else {
    act(() => [...host.querySelectorAll('button')].find((button) => button.textContent === 'Retry Replay map')!.click())
    expect(fake.map).not.toBe(lostMap)
    await act(async () => emit('style.load'))
  }
  act(() => emit('render'))
}

it('drops the previous grid notice while a new Replay renderer recovers [DON-346]', async () => {
  window.localStorage.setItem(BASEMAP_STORAGE_KEY, 'official_discovery_topo')
  fake.loadAppSettings.mockResolvedValue(settingsWithDiscovery('ready'))
  const { host, render } = await mount()
  await render(loaded)
  // The fake style has no Discovery source. The notice belongs only to that renderer.
  act(() => emit('idle'))
  expect(host.querySelector('[data-testid="irish-grid-status"]')?.textContent).toContain('unconfirmed')
  await recoverThrough(host, 'retry')
  act(() => emit('sourcedata', {sourceId: 'basemap', tile: {state: 'loaded'}}))
  act(() => emit('sourcedata', {sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content'}))
  act(() => emit('render'))
  expect(host.querySelector('[data-testid="mission-replay-map-canvas"]')?.getAttribute('aria-hidden')).toBe('false')
  expect(host.querySelector('[data-testid="irish-grid-status"]')).toBeNull()
})

/** Checks that a partial map is visible while keeping the source warning. */
function expectPartial(host: HTMLElement, warning: string) {
  expect(host.querySelector('[data-testid="operational-shell-fault"]')).toBeNull()
  expect(host.querySelector('[data-testid="mission-replay-map-canvas"]')?.getAttribute('aria-hidden')).toBe('false')
  const alerts = Array.from(host.querySelectorAll('[role="alert"]'), (alert) => alert.textContent).join(' ')
  expect(alerts).toContain(warning)
  expect(alerts).not.toContain('Replay map unavailable')
}

it.each(['restore', 'retry'] as const)('makes current evidence inspectable after %s with unavailable raster tiles [DON-388]', async (entry) => {
  const { host, render } = await mount()
  await render(loaded)
  await recoverThrough(host, entry)
  fake.rasterTilesLoaded = false
  act(() => emit('error', { sourceId: 'basemap', tile: { tileID: { key: 'unavailable' } } }))
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  act(() => emit('render'))
  expectUnavailable(host)

  fake.rasterTilesLoaded = true
  act(() => emit('render'))
  expectPartial(host, 'Basemap tiles could not be loaded')
  fake.queryRenderedFeatures.mockClear()
  act(() => emit('click', { point: { x: 10, y: 10 } }))
  expect(fake.queryRenderedFeatures).toHaveBeenCalledWith({ x: 10, y: 10 }, {
    layers: expect.arrayContaining(['review-points']),
  })

  act(() => emit('sourcedata', { sourceId: 'basemap', tile: { state: 'loaded', tileID: { key: 'unavailable' } } }))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it.each(['restore', 'retry'] as const)('makes a healthy raster visible after %s with a failed evidence source [DON-388]', async (entry) => {
  const { host, render } = await mount()
  await render(loaded)
  await recoverThrough(host, entry)
  act(() => emit('error', { sourceId: 'review-evidence', error: new Error('Worker could not read data') }))
  act(() => emit('render'))
  expectUnavailable(host)

  act(() => emit('sourcedata', { sourceId: 'basemap', tile: { state: 'loaded' } }))
  act(() => emit('render'))
  expectPartial(host, 'Replay evidence could not be drawn in full')
})

it('keeps waiting for a newer evidence submission when an obsolete worker request fails [DON-388]', async () => {
  const { host, render } = await mount()
  await render(loaded)
  await recoverThrough(host, 'restore')
  fake.workerLoaded = false
  act(() => emit('sourcedata', { sourceId: 'basemap', tile: { state: 'loaded' } }))
  act(() => emit('error', { sourceId: 'review-evidence', error: new Error('Older worker update failed') }))
  act(() => emit('render'))

  expectUnavailable(host)
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
  fake.workerLoaded = true
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  act(() => emit('render'))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})

it('clears lost style alerts and ignores late arrivals from that style [DON-388]', async () => {
  const { host } = await mount()
  const map = fake.map!
  const oldStyle = map.style
  act(() => emit('error', { error: new Error('Old style error'), style: oldStyle }))
  expect(host.querySelector('[role="alert"]')).not.toBeNull()

  act(() => map.lose())
  expectUnavailable(host)
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
  await act(async () => map.restore())
  act(() => emit('error', { sourceId: 'basemap', style: oldStyle }))
  act(() => emit('sourcedata', { sourceId: 'basemap', style: oldStyle, tile: { state: 'loaded' } }))
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  act(() => emit('render'))
  expectUnavailable(host)
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
})

it('disposes the queued MapLibre snapshot when restoring the chosen style fails [DON-388]', async () => {
  const { host, render } = await mount()
  const map = fake.map!
  await render(loaded)
  fake.setData.mockClear()
  fake.setFilter.mockClear()
  fake.replaceStyleError = new Error('Style replacement failed')
  act(() => map.lose())

  await act(async () => map.restore())
  expectUnavailable(host)
  expect(fake.removeMap).toHaveBeenCalledTimes(1)
  expect(fake.setData).not.toHaveBeenCalled()
  expect(fake.setFilter).not.toHaveBeenCalled()
  act(() => emit('error', { sourceId: 'basemap', style: map.snapshot }))
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(1)
})

it('reveals evidence once a raster with no successful tiles settles without emitting a failure [DON-388]', async () => {
  const { host, render } = await mount()
  await render(loaded)
  await recoverThrough(host, 'restore')
  vi.useFakeTimers()
  fake.rasterTilesLoaded = false
  act(() => emit('sourcedata', { sourceId: 'review-evidence', isSourceLoaded: true, sourceDataType: 'content' }))
  act(() => emit('render'))
  act(() => vi.advanceTimersByTime(600))
  expectUnavailable(host)

  fake.rasterTilesLoaded = true
  act(() => vi.advanceTimersByTime(600))
  act(() => emit('render'))
  expectPartial(host, 'Basemap tiles could not be loaded')

  act(() => emit('sourcedata', { sourceId: 'basemap', tile: { state: 'loaded', tileID: { key: 'available' } } }))
  expect(host.querySelector('[role="alert"]')).toBeNull()
})
