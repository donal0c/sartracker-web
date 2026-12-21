import { describe, expect, it, vi } from 'vitest'

import { startMeasurementRuntime } from '../../src/features/measurements/start-measurement-runtime'
import type { MeasurementRuntimeState } from '../../src/features/measurements/measurement-types'

describe('startMeasurementRuntime', () => {
  it('displays the WGS84 distance and true bearing with a geodesic midpoint', () => {
    // Python GeographicLib 2.1 Direct from the Reeks, true east, 5 km and 10 km.
    const controller = startMeasurementRuntime({ applyRuntime: vi.fn() })
    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.744, 51.999)
    const measurement = controller.registerPoint(-9.598396437345652, 51.998910013373354)
    expect(measurement).toMatchObject({
      distanceM: expect.closeTo(10000, 3), trueBearing: expect.closeTo(90, 7), label: '10.00 km True 90°',
      midpoint: [expect.closeTo(-9.671198145687868, 8), expect.closeTo(51.998977503323104, 8)],
    })
  })

  it('arms, captures two points, and returns to idle after the one-shot measurement', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    expect(latestRuntime(applyRuntime)?.mode).toBe('armed')

    const firstResult = controller.registerPoint(-9.7, 51.97)
    expect(firstResult).toBeNull()
    expect(latestRuntime(applyRuntime)?.draftStart).toEqual([-9.7, 51.97])

    const secondResult = controller.registerPoint(-9.68, 51.98)
    expect(secondResult).not.toBeNull()
    expect(secondResult?.missionId).toBe('mission-1')

    const runtime = latestRuntime(applyRuntime)
    expect(runtime?.mode).toBe('idle')
    expect(runtime?.draftStart).toBeNull()
    expect(runtime?.measurements).toHaveLength(1)
    expect(runtime?.measurements[0]?.label).toMatch(/^\d+(\.\d+)? (m|km) True \d+°$/)

    const ignoredResult = controller.registerPoint(-9.67, 51.99)
    expect(ignoredResult).toBeNull()
    expect(latestRuntime(applyRuntime)?.measurements).toHaveLength(1)
  })

  it('records a diagnostic breadcrumb when a measurement is completed [DON-226]', () => {
    const recordDiagnosticEvent = vi.fn()
    const controller = startMeasurementRuntime({
      applyRuntime: vi.fn(),
      recordDiagnosticEvent,
    })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    controller.registerPoint(-9.68, 51.98)

    expect(recordDiagnosticEvent).toHaveBeenCalledWith({
      level: 'info',
      category: 'measurement',
      event: 'measurement_completed',
      fields: {
        measurementCount: 1,
        distanceM: expect.any(Number),
        trueBearing: expect.any(Number),
      },
    })
  })

  it('clears transient state when the mission changes or is removed', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    controller.registerPoint(-9.68, 51.98)
    expect(latestRuntime(applyRuntime)?.measurements).toHaveLength(1)

    controller.refreshMission('mission-2')
    expect(latestRuntime(applyRuntime)).toMatchObject({
      activeMissionId: 'mission-2',
      mode: 'idle',
      measurements: [],
      draftStart: null,
      hoverPoint: null,
    })

    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    controller.setHoverPoint(-9.69, 51.975)
    controller.refreshMission(null)
    expect(latestRuntime(applyRuntime)).toMatchObject({
      activeMissionId: null,
      mode: 'idle',
      measurements: [],
      draftStart: null,
      hoverPoint: null,
    })
  })

  it('supports clearing measurements without dropping the mission context', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    controller.registerPoint(-9.68, 51.98)
    expect(latestRuntime(applyRuntime)?.measurements).toHaveLength(1)

    controller.clearMeasurements()
    expect(latestRuntime(applyRuntime)).toMatchObject({
      activeMissionId: 'mission-1',
      measurements: [],
      draftStart: null,
      hoverPoint: null,
    })
  })

  it('removes one measurement and keeps the others [DON-407]', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    const first = controller.registerPoint(-9.68, 51.98)
    controller.armMeasurement()
    controller.registerPoint(-9.71, 51.96)
    const second = controller.registerPoint(-9.65, 51.99)
    expect(first).not.toBeNull()
    expect(second).not.toBeNull()

    controller.removeMeasurement(first?.id ?? '')

    expect(latestRuntime(applyRuntime)).toMatchObject({
      activeMissionId: 'mission-1',
      measurements: [second],
    })
  })

  it('keeps an armed measurement in progress when another measurement is removed [DON-407]', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    const first = controller.registerPoint(-9.68, 51.98)
    controller.armMeasurement()
    controller.registerPoint(-9.71, 51.96)

    controller.removeMeasurement(first?.id ?? '')

    expect(latestRuntime(applyRuntime)).toMatchObject({
      mode: 'armed',
      measurements: [],
      draftStart: [-9.71, 51.96],
    })
  })

  it('treats removing an already-removed measurement as a no-op that keeps the rest [DON-407]', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    controller.registerPoint(-9.68, 51.98)

    controller.removeMeasurement('missing-id')

    expect(latestRuntime(applyRuntime)?.measurements).toHaveLength(1)
    expect(latestRuntime(applyRuntime)?.error).toBeNull()
  })

  it('numbers measurements 1, 2, 3 and never reuses a removed number until all are cleared [DON-407]', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })
    controller.refreshMission('mission-1')
    const measure = (offset: number) => {
      controller.armMeasurement()
      controller.registerPoint(-9.7 + offset, 51.97)
      return controller.registerPoint(-9.68 + offset, 51.98)
    }

    const first = measure(0)
    const second = measure(0.01)
    expect([first?.number, second?.number]).toEqual([1, 2])

    controller.removeMeasurement(second?.id ?? '')
    expect(measure(0.02)?.number).toBe(3)

    controller.clearMeasurements()
    expect(measure(0.03)?.number).toBe(1)

    controller.refreshMission('mission-2')
    expect(measure(0.04)?.number).toBe(1)
  })

  it('Clear all keeps a measurement in progress [DON-407]', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })
    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.7, 51.97)
    controller.registerPoint(-9.68, 51.98)
    controller.armMeasurement()
    controller.registerPoint(-9.71, 51.96)

    controller.clearMeasurements()

    expect(latestRuntime(applyRuntime)).toMatchObject({
      mode: 'armed',
      measurements: [],
      draftStart: [-9.71, 51.96],
    })
    expect(controller.registerPoint(-9.65, 51.99)?.number).toBe(1)
  })

  it('rejects an invalid first point visibly without creating preview geometry', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()

    expect(controller.registerPoint(Number.NaN, 52)).toBeNull()
    expect(latestRuntime(applyRuntime)).toMatchObject({
      mode: 'armed',
      draftStart: null,
      hoverPoint: null,
      measurements: [],
      error: expect.stringContaining('longitude'),
    })
  })

  it('rejects an invalid second point visibly while keeping the valid start point', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.5, 52)

    expect(controller.registerPoint(181, 52)).toBeNull()
    expect(latestRuntime(applyRuntime)).toMatchObject({
      mode: 'armed',
      draftStart: [-9.5, 52],
      measurements: [],
      error: expect.stringContaining('longitude'),
    })
  })

  it('rejects invalid hover points without publishing plausible preview geometry', () => {
    const applyRuntime = vi.fn<(runtime: MeasurementRuntimeState) => void>()
    const controller = startMeasurementRuntime({ applyRuntime })

    controller.refreshMission('mission-1')
    controller.armMeasurement()
    controller.registerPoint(-9.5, 52)
    controller.setHoverPoint(Number.POSITIVE_INFINITY, 52)

    expect(latestRuntime(applyRuntime)).toMatchObject({
      draftStart: [-9.5, 52],
      hoverPoint: null,
      error: expect.stringContaining('longitude'),
    })
  })
})

function latestRuntime(
  applyRuntime: ReturnType<typeof vi.fn<(runtime: MeasurementRuntimeState) => void>>,
): MeasurementRuntimeState | null {
  const lastCall = applyRuntime.mock.lastCall
  return lastCall?.[0] ?? null
}
