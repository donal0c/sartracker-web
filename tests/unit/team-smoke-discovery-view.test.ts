// @vitest-environment node
import { expect, it, vi } from 'vitest'
import { verifyDiscoveryView } from '../../scripts/team-smoke/checks/offline-map.mjs'
import { ProductFailure } from '../../scripts/team-smoke/lib/results.mjs'

const verified = 'Current view tiles verified 4/4 local tiles at tile z12'

/** Drive the real smoke verdict with a fixed result and post-pan state. */
function scenario(result: string, reset = 'Current view not checked') {
  let text = result
  const waits: (RegExp | string)[] = []
  const coverage = {
    innerText: async () => text,
    getByText: (match: RegExp | string) => ({ waitFor: async () => {
      waits.push(match)
      if (!text.match(match)) throw Object.assign(new Error('Still waiting'), { name: 'TimeoutError' })
    } }),
  }
  return { waits, shot: vi.fn(), page: { getByTestId: () => coverage, evaluate: async () => { text = reset } } }
}

it.each([
  ['Checking current view', '', 'corner'],
  [verified, verified, 'after-pan'],
  ['View checked · Not field ready', '', 'corner'],
])('records a product failure and screenshot for %s / %s', async (result, reset, shot) => {
  const app = scenario(result, reset)
  await expect(verifyDiscoveryView(app)).rejects.toBeInstanceOf(ProductFailure)
  expect(app.shot).toHaveBeenCalledWith(shot)
  expect(result === verified ? verified : 'View checked · Not field ready').toMatch(app.waits[0]!)
})

it('accepts verified then unchecked and propagates a broken browser as a tool error', async () => {
  await verifyDiscoveryView(scenario(verified))
  const app = scenario(verified)
  app.page.getByTestId = () => { throw new Error('Browser disconnected') }
  await expect(verifyDiscoveryView(app)).rejects.toThrow('Browser disconnected')
})

it.each(['Checking current view', 'View checked · Not field ready'])(
  'keeps the product failure for %s even if the screenshot fails', async result => {
    const app = scenario(result)
    app.shot.mockRejectedValue(new Error('Screenshot unavailable'))
    await expect(verifyDiscoveryView(app)).rejects.toBeInstanceOf(ProductFailure)
  })
