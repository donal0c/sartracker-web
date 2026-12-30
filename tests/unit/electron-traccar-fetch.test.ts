import { afterEach, describe, expect, it, vi } from 'vitest'

import { createElectronTraccarFetch } from '../../src/infrastructure/traccar-http/electron-traccar-fetch'

describe('electron Traccar fetch adapter', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, 'sartrackerElectron')
  })

  it('routes Traccar HTTP through the typed Electron preload bridge', async () => {
    const traccarHttpRequest = vi.fn().mockResolvedValue({
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json' },
      body: '[{"id":1}]',
    })
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true,
      value: { traccarHttpRequest },
    })

    const fetch = createElectronTraccarFetch({ timeoutMs: 12_000 })
    const response = await fetch('https://kmrtsar.eu/api/devices', {
      method: 'POST',
      headers: { Authorization: 'Basic abc123' },
      body: new URLSearchParams({ email: 'sean', password: 'sean' }),
    })

    expect(traccarHttpRequest).toHaveBeenCalledWith({
      url: 'https://kmrtsar.eu/api/devices',
      method: 'POST',
      headers: { authorization: 'Basic abc123' },
      body: 'email=sean&password=sean',
      timeoutMs: 12_000,
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/json')
    await expect(response.json()).resolves.toEqual([{ id: 1 }])
  })

  it('fails loudly when the Electron bridge is unavailable', async () => {
    const fetch = createElectronTraccarFetch()

    await expect(fetch('https://kmrtsar.eu/api/devices')).rejects.toThrow(
      'Electron Traccar bridge is not available.',
    )
  })

  it('never sends already cancelled requests, including during body preparation [DON-447]', async () => {
    const request = vi.fn()
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true, value: { traccarHttpRequest: request },
    })
    const fetch = createElectronTraccarFetch()
    const controller = new AbortController()
    const pending = fetch('https://tracking.example.test', { signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toBe(controller.signal.reason)
    await expect(fetch('https://tracking.example.test', { signal: controller.signal }))
      .rejects.toBe(controller.signal.reason)
    expect(request).not.toHaveBeenCalled()
  })

  it('retains the renderer timeout reason when the desktop download rejects on abort [DON-447]', async () => {
    const controller = new AbortController()
    const timeout = new Error('Traccar request timed out after 10000 ms.')
    let interrupt = () => {}
    const request = vi.fn(() => new Promise((_resolve, reject) => {
      interrupt = () => reject(new Error('Desktop request aborted.'))
    }))
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true, value: {
        traccarHttpRequest: request,
        traccarHttpCancel: async () => { interrupt(); return true },
      },
    })
    const pending = createElectronTraccarFetch()('https://tracking.example.test', { signal: controller.signal })
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce())
    controller.abort(timeout)
    await expect(pending).rejects.toBe(timeout)
  })

  it('cancels just the unfinished request and keeps a complete reply crossing cancellation [DON-447]', async () => {
    const reply = { body: '[1]', status: 200, statusText: 'OK', headers: {} }
    let deliver = () => {}
    const request = vi.fn().mockResolvedValueOnce(reply).mockImplementationOnce(() =>
      new Promise((resolve) => { deliver = () => resolve(reply) }))
    const cancel = vi.fn().mockResolvedValue(false)
    Object.defineProperty(window, 'sartrackerElectron', {
      configurable: true, value: { traccarHttpRequest: request, traccarHttpCancel: cancel },
    })
    const fetch = createElectronTraccarFetch()
    const controller = new AbortController()
    const init = { signal: controller.signal }
    await fetch('https://tracking.example.test', init)
    const pending = fetch('https://tracking.example.test', init)
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    deliver()
    controller.abort()
    const id = request.mock.calls[1][0].requestId
    expect(id).toEqual(expect.any(String))
    expect(id).not.toBe(request.mock.calls[0][0].requestId)
    expect(cancel).toHaveBeenCalledExactlyOnceWith(id)
    expect(await (await pending).json()).toEqual([1])
  })
})
