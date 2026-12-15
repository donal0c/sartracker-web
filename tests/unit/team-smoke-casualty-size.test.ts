// @vitest-environment node
import { PNG } from 'pngjs'
import { expect, it, vi } from 'vitest'
import { checkCasualtySize, redStarPixels } from '../../scripts/team-smoke/lib/casualty-size.mjs'
import { NotTested, ProductFailure } from '../../scripts/team-smoke/lib/results.mjs'
import workflowChecks from '../../scripts/team-smoke/checks/team-workflow.mjs'

it('counts opaque red star pixels without the white disc, ring or transparent pixels [DON-404]', () => {
  const image = new PNG({ width: 32, height: 32 })
  image.data.fill(255)
  for (const [x, y] of [[4, 11], [27, 12], [16, 16]]) image.data.set([255, 0, 0, 255], 4 * (32 * y + x))
  image.data.set([17, 24, 39, 255, 255, 0, 0, 0])
  expect(redStarPixels(PNG.sync.write(image))).toBe(3)
})

it('rejects a solid red obstruction instead of reporting a large star', () => {
  const image = new PNG({ width: 32, height: 32 })
  for (let i = 0; i < image.data.length; i += 4) image.data.set([255, 0, 0, 255], i)
  expect(redStarPixels(PNG.sync.write(image))).toBe(0)
})

it.each([
  [new NotTested('unreadable'), [], ['unreadable']],
  [new ProductFailure('no growth'), ['no growth'], []],
  [new Error('capture unavailable'), [], ['capture unavailable']],
] as const)('records the casualty result and returns to the next independent step for %s', async (error, failures, missing) => {
  const results = { findings: ['previous'], notTested: [] as string[], notes: [] as string[] }
  const close = vi.fn()
  const app = {
    page: { evaluate: vi.fn().mockResolvedValue([16]), getByTestId: (id: string) => ({
      isVisible: async () => id === 'marker-dialog', click: close, waitFor: vi.fn(),
    }) },
    shot: vi.fn().mockRejectedValue(error),
  }
  await checkCasualtySize(app, vi.fn(), results)
  expect(close).toHaveBeenCalledOnce()
  expect(app.page.evaluate).toHaveBeenCalledOnce()
  expect(results.findings).toEqual(['previous', ...failures])
  expect(results.notTested).toEqual(missing)
  expect(results.notes).toEqual([])
})

it('still reports a missing casualty when the screenshot is unreadable', async () => {
  const results = { findings: [], notTested: [], notes: [] }
  const app = {
    page: { evaluate: async () => [], getByTestId: () => ({ isVisible: async () => false }) },
    shot: vi.fn().mockRejectedValue(new Error('capture unavailable')),
  }
  await checkCasualtySize(app, vi.fn(), results)
  expect(results.findings).toEqual(['expected one saved casualty'])
  expect(results.notTested).toEqual(['capture unavailable'])
})

it('records a failed store read without interrupting the workflow', async () => {
  const results = { findings: [], notTested: [], notes: [] }
  const app = {
    page: { evaluate: vi.fn().mockRejectedValue(new Error('store unavailable')), getByTestId: () => ({ isVisible: async () => false }) },
    shot: vi.fn().mockRejectedValue(new Error('capture unavailable')),
  }
  await checkCasualtySize(app, vi.fn(), results)
  expect(results.findings).toEqual([])
  expect(results.notTested).toEqual(['capture unavailable', 'Casualty store read: store unavailable'])
})

it.each([new NotTested('cannot read roster'), new ProductFailure('cannot read roster')])('keeps prior findings when a later step stops with %s', async error => {
  const check = workflowChecks.find(item => item.id === 'team-workflow')
  const scenario = async (_ctx: unknown, findings: string[]) => {
    findings.push('incorrect conversion')
    throw error
  }
  await expect(check.run.call({ scenario }, {})).rejects.toThrow(/incorrect conversion.*cannot read roster/)
})
