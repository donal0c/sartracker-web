import { describe, expect, it } from 'vitest'

import { shouldCancelMeasurementOnKey } from '../../src/features/map/use-map-measurement-interactions'

describe('measurement Escape handling [DON-407]', () => {
  const escape = (defaultPrevented: boolean) =>
    ({ key: 'Escape', defaultPrevented }) as Pick<KeyboardEvent, 'key' | 'defaultPrevented'>

  it('cancels an armed measurement on Escape', () => {
    expect(shouldCancelMeasurementOnKey(escape(false), 'armed')).toBe(true)
  })

  it('leaves the measurement alone when a panel question already handled Escape', () => {
    expect(shouldCancelMeasurementOnKey(escape(true), 'armed')).toBe(false)
  })

  it('ignores other keys and an idle tool', () => {
    expect(shouldCancelMeasurementOnKey({ key: 'Enter', defaultPrevented: false }, 'armed')).toBe(false)
    expect(shouldCancelMeasurementOnKey(escape(false), 'idle')).toBe(false)
  })
})
