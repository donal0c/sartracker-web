'use strict'

const MAX_REDIRECTS = 5

/**
 * Sends one Traccar request, following redirects only within the same server.
 * Automatic redirects can repeat a login body at whatever address the reply
 * names, so a different scheme, host or port is refused before it is contacted
 * [DON-219].
 *
 * @param {typeof fetch} fetchFn
 * @param {string} url
 * @param {RequestInit} init
 * @returns {Promise<Response>}
 */
async function fetchFromSameServer(fetchFn, url, init = {}) {
  const { origin } = new URL(url)
  let target = url
  let request = { ...init, redirect: 'manual' }
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await fetchFn(target, request)
    const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null
    if (location === null) return response
    await response.body?.cancel().catch(() => undefined)
    let next
    try {
      next = new URL(location, target)
    } catch {
      throw new Error('The tracking server sent an unusable redirect. Check the server address in Settings.')
    }
    if (next.origin !== origin) {
      throw new Error('The tracking server redirected to a different address, so the login was not sent there. Check the server address in Settings.')
    }
    target = next.href
    const method = (request.method ?? 'GET').toUpperCase()
    // As browsers do: these replies turn a form post into a plain read.
    if ((response.status === 303 && method !== 'HEAD') || ([301, 302].includes(response.status) && method === 'POST')) {
      const headers = new Headers(request.headers)
      headers.delete('content-type')
      headers.delete('content-length')
      request = { ...request, method: 'GET', body: undefined, headers }
    }
  }
  throw new Error('The tracking server sent too many redirects. Check the server address in Settings.')
}

module.exports = { fetchFromSameServer }
