import {
  assertValidBearing,
  formatDistance,
  geodesicBearing,
  geodesicBearingEndpoint,
  geodesicDistance,
  assertValidWgs84Coordinate,
  trueToMagnetic,
  type LonLat,
} from '../drawings/drawing-math'
import type { DiagnosticEventInput } from '../diagnostics/diagnostic-event-log'
import type { Measurement, MeasurementRuntimeState } from './measurement-types'

type MutableMeasurementState = {
  activeMissionId: string | null
  mode: 'idle' | 'armed'
  measurements: Measurement[]
  draftStart: LonLat | null
  hoverPoint: LonLat | null
  error: string | null
  nextNumber: number
}

export type MeasurementRuntimeController = {
  readonly refreshMission: (missionId: string | null) => void
  readonly armMeasurement: () => void
  readonly cancelMeasurement: () => void
  readonly registerPoint: (lon: number, lat: number) => Measurement | null
  readonly setHoverPoint: (lon: number | null, lat: number | null) => void
  readonly clearMeasurements: () => void
  /** Removes one measurement by id and keeps the others and any measurement in progress. */
  readonly removeMeasurement: (measurementId: string) => void
}

type StartMeasurementRuntimeDependencies = {
  readonly applyRuntime: (runtime: MeasurementRuntimeState) => void
  readonly recordDiagnosticEvent?: (event: DiagnosticEventInput) => void | Promise<void>
}

/**
 * Starts the measurement runtime controller used by the sidebar panel and the map.
 */
export function startMeasurementRuntime(
  dependencies: StartMeasurementRuntimeDependencies,
): MeasurementRuntimeController {
  const state: MutableMeasurementState = {
    activeMissionId: null,
    mode: 'idle',
    measurements: [],
    draftStart: null,
    hoverPoint: null,
    error: null,
    nextNumber: 1,
  }

  publishRuntime()

  return {
    refreshMission: (missionId) => {
      if (state.activeMissionId === missionId) {
        return
      }

      state.activeMissionId = missionId
      state.mode = 'idle'
      state.measurements = []
      state.nextNumber = 1
      state.draftStart = null
      state.hoverPoint = null
      state.error = null
      publishRuntime()
    },
    armMeasurement: () => {
      if (state.activeMissionId === null) {
        return
      }

      state.mode = 'armed'
      state.draftStart = null
      state.hoverPoint = null
      state.error = null
      publishRuntime()
    },
    cancelMeasurement: () => {
      state.mode = 'idle'
      state.draftStart = null
      state.hoverPoint = null
      state.error = null
      publishRuntime()
    },
    registerPoint: (lon, lat) => {
      if (state.activeMissionId === null || state.mode !== 'armed') {
        return null
      }

      try {
        assertValidWgs84Coordinate(lon, lat, 'measurement')
      } catch (runtimeError) {
        state.hoverPoint = null
        state.error = toErrorMessage(runtimeError)
        publishRuntime()
        return null
      }

      const nextPoint: LonLat = [lon, lat]
      state.error = null
      if (state.draftStart === null) {
        state.draftStart = nextPoint
        state.hoverPoint = null
        publishRuntime()
        return null
      }

      // A second click on the exact start point would describe a zero-length measurement
      // with an undefined bearing. Ignore it and keep waiting for a distinct endpoint
      // rather than committing a degenerate measurement.
      if (nextPoint[0] === state.draftStart[0] && nextPoint[1] === state.draftStart[1]) {
        state.hoverPoint = null
        publishRuntime()
        return null
      }

      let measurement: Measurement
      try {
        measurement = createMeasurement(
          state.activeMissionId,
          state.draftStart,
          nextPoint,
          state.nextNumber,
        )
      } catch (runtimeError) {
        state.error = toErrorMessage(runtimeError)
        publishRuntime()
        return null
      }

      state.measurements = [...state.measurements, measurement]
      state.nextNumber += 1
      void dependencies.recordDiagnosticEvent?.({
        level: 'info',
        category: 'measurement',
        event: 'measurement_completed',
        fields: {
          measurementCount: state.measurements.length,
          distanceM: Math.round(measurement.distanceM),
          trueBearing: Math.round(measurement.trueBearing),
        },
      })
      state.mode = 'idle'
      state.draftStart = null
      state.hoverPoint = null
      state.error = null
      publishRuntime()
      return measurement
    },
    setHoverPoint: (lon, lat) => {
      if (state.mode !== 'armed' || state.draftStart === null) {
        if (state.hoverPoint !== null) {
          state.hoverPoint = null
          publishRuntime()
        }
        return
      }

      if (lon === null || lat === null) {
        if (state.hoverPoint !== null) {
          state.hoverPoint = null
          publishRuntime()
        }
        return
      }

      try {
        assertValidWgs84Coordinate(lon, lat, 'measurement hover')
      } catch (runtimeError) {
        state.hoverPoint = null
        state.error = toErrorMessage(runtimeError)
        publishRuntime()
        return
      }

      state.error = null
      state.hoverPoint = [lon, lat]
      publishRuntime()
    },
    clearMeasurements: () => {
      // Clears completed measurements only: a measurement in progress is the
      // operator's current work and stays, with its first point (DON-407).
      state.measurements = []
      state.nextNumber = 1
      publishRuntime()
    },
    removeMeasurement: (measurementId) => {
      const remaining = state.measurements.filter(
        (measurement) => measurement.id !== measurementId,
      )
      // Already gone (for example a double click): the operator's intent is met,
      // so leave every other measurement and any draft untouched.
      if (remaining.length === state.measurements.length) {
        return
      }

      state.measurements = remaining
      publishRuntime()
    },
  }

  function publishRuntime(): void {
    dependencies.applyRuntime({
      activeMissionId: state.activeMissionId,
      mode: state.mode,
      measurements: state.measurements,
      draftStart: state.draftStart,
      hoverPoint: state.hoverPoint,
      error: state.error,
    })
  }
}

/**
 * Builds a stable operator-facing measurement model from two clicked points.
 */
export function createMeasurement(
  missionId: string,
  start: LonLat,
  end: LonLat,
  number: number,
): Measurement {
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`Measurement number must be a whole number from 1, got ${String(number)}.`)
  }
  const distanceM = geodesicDistance(start[0], start[1], end[0], end[1])
  const trueBearing = geodesicBearing(start[0], start[1], end[0], end[1])
  if (trueBearing === null) {
    throw new Error('A measurement requires two distinct points.')
  }
  const magneticBearing = trueToMagnetic(trueBearing)
  const midpoint = geodesicBearingEndpoint(start[0], start[1], trueBearing, distanceM / 2)

  return {
    id: crypto.randomUUID(),
    missionId,
    number,
    start,
    end,
    midpoint,
    distanceM,
    trueBearing,
    magneticBearing,
    label: formatMeasurementLabel(distanceM, trueBearing),
  }
}

/**
 * Formats the permanent map/sidebar label for a measurement.
 */
export function formatMeasurementLabel(
  distanceM: number,
  trueBearing: number,
): string {
  assertValidBearing(trueBearing, 'measure')
  return `${formatDistance(distanceM)} ${Math.round(trueBearing)}°`
}

/**
 * Formats the numbered label shown both on the map and in the measurement
 * list, so a volunteer can match a row to its line even when readouts repeat.
 */
export function formatNumberedMeasurementLabel(
  measurement: Pick<Measurement, 'number' | 'label'>,
): string {
  return `#${measurement.number} ${measurement.label}`
}

/** Converts a runtime failure into a concise operator-visible message. */
function toErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message
  }

  return 'Measurement point was rejected.'
}
