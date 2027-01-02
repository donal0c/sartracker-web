import { expect, it } from 'vitest'

import { hiddenReplayCategories } from '../../src/features/mission-review/replay-evidence-style'

it('shows Replay as the map was, hiding only what had been removed by then', () => {
  expect(hiddenReplayCategories([], { showRemoved: false, hideLater: false })).toEqual(['breadcrumbs_removed'])
  expect(hiddenReplayCategories([], { showRemoved: true, hideLater: false })).toEqual([])
  expect(hiddenReplayCategories([], { showRemoved: false, hideLater: true }))
    .toEqual(['breadcrumbs_removed', 'breadcrumbs_removed_later'])
})

it('turns every kind of breadcrumb off with the Breadcrumbs tick, and nothing else', () => {
  const hidden = hiddenReplayCategories(['breadcrumbs'], { showRemoved: true, hideLater: false })
  expect(hidden).toEqual(['breadcrumbs', 'breadcrumbs_removed', 'breadcrumbs_removed_later'])
  expect(hidden).not.toContain('current')
})
