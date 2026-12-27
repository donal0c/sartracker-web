import { afterEach, describe, expect, it, vi } from 'vitest'

import { registerOfficialMapProtocol } from '../../src/features/map/official-map-protocol'
import { describeDiscovery } from '../../src/features/map/discovery-notice'

describe('official map MapLibre protocol', () => {
  it('withdraws earlier provenance after a failed reload', async () => {
    const addProtocol = vi.fn()
    const fetchOfficialMapTile = vi.fn().mockResolvedValueOnce({ discovery: 'online', bytesBase64: 'AQIDBA==' })
      .mockRejectedValueOnce(new Error('Outage'))
    Object.defineProperty(window, 'sartrackerElectron', { configurable: true, value: { fetchOfficialMapTile } })
    const unregister = registerOfficialMapProtocol({ addProtocol, removeProtocol: vi.fn() })
    const [, loadTile] = addProtocol.mock.calls[0]!
    const request = { url: 'sartracker-official-map://tile/official_discovery_topo/19/262144/262144.png' }
    const view = { west: 0, east: 0.0001, south: -0.0001, north: 0 }
    await loadTile(request)
    expect(describeDiscovery(view, 20)).toContain('online')
    await expect(loadTile(request)).rejects.toThrow('Outage')
    expect(describeDiscovery(view, 20)).toBe('')
    unregister()
  })
  afterEach(() => {
    Reflect.deleteProperty(window, 'sartrackerElectron')
  })

  it('registers a MapLibre protocol that loads official tile bytes through Electron preload', async () => {
    const addProtocol = vi.fn()
    const removeProtocol = vi.fn()
    const fetchOfficialMapTile = vi.fn().mockResolvedValue({
      contentType: 'image/png',
      bytesBase64: 'AQIDBA==',
    })
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true,
      value: { fetchOfficialMapTile },
    })

    const unregister = registerOfficialMapProtocol({ addProtocol, removeProtocol })

    expect(addProtocol).toHaveBeenCalledOnce()
    const [, loadTile] = addProtocol.mock.calls[0]!
    await expect(
      loadTile({ url: 'sartracker-official-map://tile/official_discovery_topo/12/1935/1344.png' }),
    ).resolves.toEqual({
      data: Uint8Array.from([1, 2, 3, 4]).buffer,
    })
    expect(fetchOfficialMapTile).toHaveBeenCalledWith(
      'sartracker-official-map://tile/official_discovery_topo/12/1935/1344.png',
    )

    unregister()
    expect(removeProtocol).toHaveBeenCalledWith('sartracker-official-map')
  })

  it('fails loudly when official tiles are requested outside Electron', async () => {
    const addProtocol = vi.fn()

    registerOfficialMapProtocol({ addProtocol, removeProtocol: vi.fn() })

    const [, loadTile] = addProtocol.mock.calls[0]!
    await expect(
      loadTile({ url: 'sartracker-official-map://tile/official_discovery_topo/12/1935/1344.png' }),
    ).rejects.toThrow('Electron official map bridge is not available.')
  })

  it('keeps the protocol registered until the last map using it is removed [DON-314]', () => {
    const addProtocol = vi.fn()
    const removeProtocol = vi.fn()
    const registry = { addProtocol, removeProtocol }

    const unregisterLiveMap = registerOfficialMapProtocol(registry)
    const unregisterReplayMap = registerOfficialMapProtocol(registry)
    unregisterReplayMap()
    unregisterReplayMap()

    expect(removeProtocol).not.toHaveBeenCalled()
    unregisterLiveMap()
    expect(removeProtocol).toHaveBeenCalledOnce()
    expect(addProtocol).toHaveBeenCalledOnce()
  })
})
