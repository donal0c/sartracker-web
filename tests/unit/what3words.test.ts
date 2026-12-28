// @vitest-environment node
import { createRequire } from 'node:module'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { createWhat3words } = require('../../electron/what3words.cjs')
const { createWordKeyStore } = require('../../electron/what3words-key.cjs')
const key = 'synthetic-only'
const words = 'test.three.words'
const coordinates = { lat: 52.1, lng: -9.5 }
const lookup = { action: 'lookup', words, id: 'one' }
const valid = () => Response.json({ words, coordinates, ignored: key })
const folders: string[] = []

afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })))
})

/** Exercises the actual service without contacting the provider. */
function fixture() {
  const store = {
    read: vi.fn(async (): Promise<string | null> => key),
    save: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  }
  const fetchFn = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async () => valid())
  return { store, fetchFn, request: createWhat3words({ store, fetchFn }) }
}

describe('what3words desktop boundary', () => {
  it('only sends an explicit, exact request with a header and no redirects', async () => {
    const { request, fetchFn } = fixture()
    expect(await request({ ...lookup, words: '///Test.three.words' }))
      .toEqual({ code: 'found', latitude: 52.1, longitude: -9.5 })
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.what3words.com/v3/convert-to-coordinates?words=test.three.words',
      expect.objectContaining({ headers: { 'X-Api-Key': key }, redirect: 'error', cache: 'no-store' }),
    )
  })

  it('rejects malformed input, missing keys and unavailable secure storage locally', async () => {
    const { request, fetchFn, store } = fixture()
    for (const input of ['a.b.c.extra', 'one.two', 'x.y.z?key=more', 42]) {
      expect(await request({ ...lookup, words: input })).toEqual({ code: 'address' })
    }
    store.read.mockResolvedValueOnce(null)
    expect(await request(lookup)).toEqual({ code: 'missing' })
    store.read.mockRejectedValueOnce(Error(key))
    expect(await request(lookup)).toEqual({ code: 'storage' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each([[400, 'address'], [401, 'rejected'], [402, 'limit'], [403, 'denied'], [429, 'rateLimited'], [503, 'service']])(
    'reports %s without provider content', async (status, code) => {
      const { request, fetchFn } = fixture()
      fetchFn.mockResolvedValueOnce(new Response(key, { status: Number(status) }))
      expect(await request(lookup)).toEqual({ code })
      fetchFn.mockResolvedValueOnce(new Response(key, { status: Number(status) }))
      expect(await request({ action: 'test', id: 'example' })).toEqual({ code })
    },
  )

  it('rejects substitutions, invalid coordinates and network failures without leaking data', async () => {
    const { request, fetchFn } = fixture()
    for (const body of [
      { words: 'test.other.words', coordinates }, { words, coordinates: { lat: 91, lng: 0 } },
      { words, coordinates: { lat: '52', lng: -9 } }, { words, coordinates: { lat: 50, lng: 181 } },
      { words, error: key, coordinates }, null,
    ]) {
      fetchFn.mockResolvedValueOnce(Response.json(body))
      expect(await request(lookup)).toEqual({ code: 'invalid' })
    }
    fetchFn.mockRejectedValueOnce(Error(key))
    expect(await request(lookup)).toEqual({ code: 'network' })
    fetchFn.mockRejectedValueOnce(Error(key))
    expect(await request({ action: 'test', id: 'example' })).toEqual({ code: 'network' })
  })

  it('uses an explicit session key without persistence, then replaces and removes it', async () => {
    const { request, fetchFn, store } = fixture()
    expect(await request({ action: 'session', key: 'temporary' })).toEqual({ code: 'session' })
    expect(store.save).not.toHaveBeenCalled()
    await request(lookup)
    expect(fetchFn.mock.calls[0]?.[1].headers).toEqual({ 'X-Api-Key': 'temporary' })
    expect(await request({ action: 'save', key })).toEqual({ code: 'saved' })
    expect(store.save).toHaveBeenCalledWith(key)
    fetchFn.mockResolvedValueOnce(Response.json({ words: 'filled.count.soap', coordinates }))
    expect(await request({ action: 'test', id: 'test' })).toEqual({ code: 'tested' })
    expect(fetchFn.mock.calls[1]?.[0]).toContain('words=filled.count.soap')
    expect(fetchFn.mock.calls[1]?.[1].headers).toEqual({ 'X-Api-Key': key })
    expect(await request({ action: 'remove' })).toEqual({ code: 'removed' })
    expect(store.remove).toHaveBeenCalled()
  })

  it('keeps the temporary key active after failed removal without falling back to the saved key', async () => {
    const { request, fetchFn, store } = fixture()
    await request({ action: 'session', key: 'temporary' })
    store.remove.mockRejectedValueOnce(Error(key))
    expect(await request({ action: 'remove' })).toEqual({ code: 'removeFailed' })
    expect(await request({ action: 'status' })).toEqual({ code: 'session' })
    await request(lookup)
    expect(store.read).not.toHaveBeenCalled()
    expect(fetchFn.mock.calls[0]?.[1].headers).toEqual({ 'X-Api-Key': 'temporary' })
    expect(await request({ action: 'remove' })).toEqual({ code: 'removed' })
    expect(await request({ action: 'status' })).toEqual({ code: 'idle' })
  })

  it('releases a cancelled request immediately without disturbing a newer operation', async () => {
    const { request, fetchFn } = fixture()
    let finishOld!: (value: Response) => void
    let finishNew!: (value: Response) => void
    fetchFn.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    fetchFn.mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve }))
    await request({ action: 'session', key })
    const old = request(lookup)
    await request({ action: 'cancel', id: 'one' })
    expect(await request({ action: 'session', key: 'next' })).toEqual({ code: 'session' })
    const next = request({ ...lookup, id: 'two' })
    await request({ action: 'cancel', id: 'one' })
    finishOld(valid())
    expect(await old).toEqual({ code: 'cancelled' })
    expect(await request({ action: 'remove' })).toEqual({ code: 'busy' })
    finishNew(valid())
    expect((await next).code).toBe('found')
  })

  it('rejects empty keys, serialises work and cancels in-flight network access', async () => {
    const { request, fetchFn, store } = fixture()
    expect(await request({ action: 'save', key: '' })).toEqual({ code: 'rejected' })
    expect(store.save).not.toHaveBeenCalled()
    await request({ action: 'session', key })
    fetchFn.mockImplementationOnce((_url, options) => new Promise((_resolve, reject) => {
      options.signal!.addEventListener('abort', () => reject(Error(key)))
    }))
    const pending = request(lookup)
    expect(await request({ action: 'remove' })).toEqual({ code: 'busy' })
    expect(await request(lookup)).toEqual({ code: 'busy' })
    expect(store.remove).not.toHaveBeenCalled()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    await request({ action: 'cancel', id: 'one' })
    expect(await pending).toEqual({ code: 'cancelled' })
    expect((await request(lookup)).code).toBe('found')
  })

  it('tells an absent Linux key from a failed helper, and aborts a blocked unlock', async () => {
    const execute = vi.fn((_path, [command], _options, callback) => {
      queueMicrotask(() => callback(command === 'lookup' ? { code: 1 } : null, '', ''))
      return { stdin: { on: vi.fn(), end: vi.fn() } }
    })
    const store = createWordKeyStore({ userDataPath: '/private/fake-profile', platform: 'linux', execute })
    const fetchFn = vi.fn()
    const request = createWhat3words({ store, fetchFn })
    expect(await request(lookup)).toEqual({ code: 'missing' })
    expect(await request({ action: 'remove' })).toEqual({ code: 'removed' })
    expect(execute.mock.calls.map(call => call[1][0])).toEqual(['lookup', 'search', 'lookup', 'search'])
    const [read, search] = execute.mock.calls
    expect(search![1]).toEqual(['search', '--all', ...read![1].slice(1)])
    expect(search![2].signal).toBe(read![2].signal)
    execute.mockImplementationOnce((_path, _args, _options, callback) => {
      queueMicrotask(() => callback({ code: 1 }, '', key))
      return { stdin: { on: vi.fn(), end: vi.fn() } }
    })
    expect(await request(lookup)).toEqual({ code: 'storage' })
    execute.mockImplementationOnce((_path, _args, options, callback) => {
      options.signal.addEventListener('abort', () => callback(Error(key), '', ''))
      return { stdin: { on: vi.fn(), end: vi.fn() } }
    })
    const pending = request(lookup)
    await request({ action: 'cancel', id: 'one' })
    expect(await pending).toEqual({ code: 'cancelled' })
    expect(await request(lookup)).toEqual({ code: 'missing' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it.each([
    { reason: 'locked match', stdout: 'locked', stderr: '', error: null },
    { reason: 'diagnostic', stdout: '', stderr: key, error: null },
    { reason: 'failed search', stdout: '', stderr: '', error: { code: 1 } },
  ])('does not confirm absence after a dismissed unlock and $reason', async ({ stdout, stderr, error }) => {
    const execute = vi.fn((_path, [command], _options, callback) => {
      if (command === 'lookup') callback({ code: 1 }, '', '')
      else callback(error, stdout, stderr)
      return { stdin: { on: vi.fn(), end: vi.fn() } }
    })
    const store = createWordKeyStore({ userDataPath: '/private/fake-profile', platform: 'linux', execute })
    const fetchFn = vi.fn()
    const request = createWhat3words({ store, fetchFn })
    expect(await request(lookup)).toEqual({ code: 'storage' })
    expect(await request({ action: 'test', id: 'example' })).toEqual({ code: 'storage' })
    await request({ action: 'session', key: 'temporary' })
    expect(await request({ action: 'remove' })).toEqual({ code: 'removeFailed' })
    expect(await request({ action: 'status' })).toEqual({ code: 'session' })
    expect(execute.mock.calls.map(call => call[1][0])).not.toContain('clear')
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('does not start a search after the operator cancels a Linux lookup', async () => {
    const execute = vi.fn((_path, _args, _options, callback) => {
      callback({ code: 1 }, '', '')
      return { stdin: { on: vi.fn(), end: vi.fn() } }
    })
    const store = createWordKeyStore({ userDataPath: '/private/fake-profile', platform: 'linux', execute })
    const request = createWhat3words({ store, fetchFn: vi.fn() })
    const pending = request(lookup)
    await request({ action: 'cancel', id: lookup.id })
    expect(await pending).toEqual({ code: 'cancelled' })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('withholds confirmation if a Linux entry remains after clear', async () => {
    const execute = vi.fn((_path, [command], _options, callback) => {
      callback(null, command === 'clear' ? '' : key, '')
      return { stdin: { on: vi.fn(), end: vi.fn() } }
    })
    const store = createWordKeyStore({ userDataPath: '/private/fake-profile', platform: 'linux', execute })
    await expect(store.remove()).rejects.toThrow('Secret Service unavailable')
    expect(execute.mock.calls.map(call => call[1][0])).toEqual(['lookup', 'clear', 'search'])
  })

  it('keeps Linux temporary use explicit when secret-tool is absent and reloads only saved keys', async () => {
    let installed = false
    let saved: string | undefined
    const execute = vi.fn((_path, [command], _options, callback) => ({
      stdin: {
        on: vi.fn(),
        end(value?: string) {
          if (!installed) return callback({ code: 'ENOENT' }, '', '')
          if (command === 'store') saved = value
          if (command === 'clear') saved = undefined
          if (command === 'lookup' && !saved) return callback({ code: 1 }, '', '')
          callback(null, command === 'lookup' ? saved : '', '')
        },
      },
    }))
    const fetchFn = vi.fn<(url: string, options: RequestInit) => Promise<Response>>(async () =>
      Response.json({ words: 'filled.count.soap', coordinates }))
    const open = () => createWhat3words({
      store: createWordKeyStore({ userDataPath: '/private/fake-profile', platform: 'linux', execute }),
      fetchFn,
    })
    const request = open()
    const test = { action: 'test', id: 'example' }
    expect(await request({ action: 'save', key })).toEqual({ code: 'storage' })
    expect(await request(test)).toEqual({ code: 'storage' })
    expect(fetchFn).not.toHaveBeenCalled()
    await request({ action: 'session', key: 'temporary' })
    expect(await request({ action: 'remove' })).toEqual({ code: 'removeFailed' })
    expect(await request(test)).toEqual({ code: 'tested' })
    expect(fetchFn.mock.calls[0]?.[1].headers).toEqual({ 'X-Api-Key': 'temporary' })
    installed = true
    expect(await request({ action: 'save', key })).toEqual({ code: 'saved' })
    expect(await request({ action: 'status' })).toEqual({ code: 'idle' })
    await request({ action: 'session', key: 'another-temporary' })
    const restarted = open()
    expect(await restarted(test)).toEqual({ code: 'tested' })
    expect(fetchFn.mock.calls[1]?.[1].headers).toEqual({ 'X-Api-Key': key })
    expect(await restarted({ action: 'remove' })).toEqual({ code: 'removed' })
    expect(await open()(test)).toEqual({ code: 'missing' })
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('cancels while unlocking the keyring without sending a stale request', async () => {
    const { request, fetchFn } = fixture()
    const pending = request(lookup)
    expect(await request({ action: 'cancel', id: 'one' })).toEqual({ code: 'cancelled' })
    expect(await pending).toEqual({ code: 'cancelled' })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('uses a bounded Linux helper with the key only on stdin and no plaintext fallback', async () => {
    const end = vi.fn()
    const execute = vi.fn((_path, [command], _options, callback) => {
      queueMicrotask(() => callback(null, command === 'lookup' ? key : '', ''))
      return { stdin: { on: vi.fn(), end } }
    })
    const store = createWordKeyStore({ userDataPath: '/private/fake-profile', platform: 'linux', execute })
    await store.save(key)
    expect(end).toHaveBeenCalledWith(key)
    expect(await store.read()).toBe(key)
    await store.remove()
    for (const [file, args, options] of execute.mock.calls) {
      expect(file).toBe('/usr/bin/secret-tool')
      expect(args.join(' ')).not.toContain(key)
      expect(args.join(' ')).not.toContain('fake-profile')
      expect(options.timeout).toBe(10000)
    }
    execute.mockImplementationOnce(() => { throw Error('unavailable') })
    await expect(store.save(key)).rejects.toThrow()
  })

  it('stores ciphertext in a separate profile file and can reload and remove after restart', async () => {
    const userDataPath = await mkdtemp(path.join(os.tmpdir(), 'words-test-'))
    folders.push(userDataPath)
    const safeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (value: string) => Buffer.from(value.split('').reverse().join('')),
      decryptString: (value: Buffer) => value.toString().split('').reverse().join(''),
    }
    const open = () => createWordKeyStore({ userDataPath, safeStorage, platform: 'win32' })
    await open().save(key)
    const files = await readdir(userDataPath)
    expect(files).toHaveLength(1)
    expect((await readFile(path.join(userDataPath, files[0]!))).toString()).not.toContain(key)
    expect(await open().read()).toBe(key)
    await open().remove()
    expect(await open().read()).toBeNull()
    safeStorage.isEncryptionAvailable = () => false
    await expect(open().save(key)).rejects.toThrow()
    expect(await readdir(userDataPath)).toEqual([])
  })
})
