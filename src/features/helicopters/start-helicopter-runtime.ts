import type {
  Helicopter,
  HelicopterSlotKey,
  MissionStore,
  UpsertHelicopterInput,
} from '../../infrastructure/mission-store/tauri-mission-store'
import type { HelicopterRuntimeState } from './helicopter-store'

type HelicopterStoreBoundary = Pick<
  MissionStore,
  'listHelicopters' | 'upsertHelicopter' | 'deleteHelicopter'
>

type StartHelicopterRuntimeDependencies = {
  readonly helicopterStore: HelicopterStoreBoundary
  readonly applyRuntime: (runtime: HelicopterRuntimeState) => void
  /**
   * Records a save or clear that failed. It is called for every failure, whatever
   * mission or panel is open by then, so none goes unseen [DON-466].
   */
  readonly reportFailure: (failure: HelicopterFailure) => void
  /** Removes the failure recorded under one key: that same change has now succeeded. */
  readonly clearFailure: (key: string) => void
  /** The open mission's name, read when a request is made so a later failure can name it. */
  readonly missionName: (missionId: string) => string | null
}

type HelicopterFailure = {
  readonly key: string
  readonly kind: 'helicopter'
  readonly missionId: string
  readonly missionName: string | null
  readonly message: string
  readonly headline: string
  readonly subject: string
  readonly detail: string
}

export type HelicopterRuntimeController = {
  readonly refreshMission: (missionId: string | null) => Promise<void>
  readonly upsertSlot: (
    input: Omit<UpsertHelicopterInput, 'mission_id'>,
  ) => Promise<Helicopter | null>
  readonly clearSlot: (slotKey: HelicopterSlotKey, expected?: Helicopter) => Promise<boolean>
}

const EMPTY_RUNTIME: HelicopterRuntimeState = {
  activeMissionId: null,
  helicopters: [],
  loading: false,
  loadError: null,
  saving: false,
  clearingSlot: null,
  error: null,
}

export async function startHelicopterRuntime(
  dependencies: StartHelicopterRuntimeDependencies,
): Promise<HelicopterRuntimeController> {
  let state: HelicopterRuntimeState = EMPTY_RUNTIME
  let refreshToken = 0
  const writing = new Map<string, number>()

  publishRuntime()

  const controller: HelicopterRuntimeController = {
    refreshMission: async (missionId) => {
      // Do not race a list read against this mission's pending write.
      if (state.saving && missionId === state.activeMissionId) return
      const token = ++refreshToken
      state = {
        ...state,
        activeMissionId: missionId,
        helicopters: missionId === state.activeMissionId ? state.helicopters : [],
        loading: missionId !== null,
        loadError: missionId === state.activeMissionId ? state.loadError : null,
        saving: false,
        clearingSlot: null,
        error: null,
      }
      publishRuntime()

      if (missionId === null) {
        state = {
          ...state,
          helicopters: [],
          loading: false,
        }
        publishRuntime()
        return
      }

      // On A → B → A the original write may still be pending. Its completion triggers the read.
      if (writing.has(missionId)) return
      try {
        const helicopters = await dependencies.helicopterStore.listHelicopters(missionId)
        if (token !== refreshToken || state.activeMissionId !== missionId) {
          return
        }

        const slots = new Set(helicopters.map(row => row.slot_key))
        if (slots.size !== helicopters.length || new Set(helicopters.map(row => row.id)).size !== helicopters.length ||
            helicopters.some(row => row.mission_id !== missionId || !row.id || !/^slot_[1-4]$/.test(row.slot_key))) {
          throw new Error('The saved helicopter list contains conflicting records.')
        }
        state = {
          ...state,
          helicopters: sortHelicopters(helicopters),
          loading: false,
          loadError: null,
          error: null,
        }
        publishRuntime()
      } catch (error) {
        if (token !== refreshToken || state.activeMissionId !== missionId) {
          return
        }

        console.error('Helicopter list failed', error)
        state = {
          ...state,
          helicopters: [],
          loading: false,
          loadError: toErrorMessage(error),
        }
        publishRuntime()
      }
    },
    upsertSlot: async (input) => {
      const missionId = state.activeMissionId
      if (missionId === null || state.saving || state.loading || state.loadError !== null) {
        return null
      }
      const token = refreshToken
      const note = failureNote('save', missionId, input.slot_key, input.call_sign, input)
      writing.set(missionId, token)

      state = {
        ...state,
        saving: true,
        error: null,
      }
      publishRuntime()

      try {
        const helicopter = await dependencies.helicopterStore.upsertHelicopter({
          ...input,
          mission_id: missionId,
        })
        // Only a save made since the last switch may remove a warning: a late one says nothing about a newer failure.
        if (token !== refreshToken) return null
        note.clear()
        state = {
          ...state,
          helicopters: upsertHelicopter(state.helicopters, helicopter),
          saving: false,
          error: null,
        }
        publishRuntime()
        return helicopter
      } catch (error) {
        console.error('Helicopter save failed', error)
        note.report(toErrorMessage(error))
        if (token !== refreshToken) return null
        await reconcile(missionId, toErrorMessage(error))
        return null
      } finally {
        await releaseWrite(missionId, token)
      }
    },
    clearSlot: async (slotKey, expected) => {
      if (state.saving || state.loading || state.loadError !== null) {
        return false
      }
      const token = refreshToken

      const helicopter = expected ?? state.helicopters.find((entry) => entry.slot_key === slotKey)
      if (helicopter === undefined || helicopter.mission_id !== state.activeMissionId || helicopter.slot_key !== slotKey) {
        return false
      }
      const note = failureNote('clear', helicopter.mission_id, slotKey, helicopter.call_sign)
      const missionId = helicopter.mission_id
      writing.set(missionId, token)

      state = {
        ...state,
        saving: true,
        clearingSlot: slotKey,
        error: null,
      }
      publishRuntime()

      try {
        const didDelete = await dependencies.helicopterStore.deleteHelicopter(helicopter.id, helicopter)
        if (!didDelete) note.reportNotFound()
        if (token !== refreshToken) return false
        if (!didDelete) {
          await reconcile(missionId, 'Could not clear this helicopter. Check the slot before trying again.')
          return false
        }
        note.clear()
        state = {
          ...state,
          helicopters: state.helicopters.filter((entry) => entry.id !== helicopter.id),
          saving: false,
          clearingSlot: null,
          error: null,
        }
        publishRuntime()
        return didDelete
      } catch (error) {
        console.error('Helicopter clear failed', error)
        note.report(toErrorMessage(error))
        if (token !== refreshToken) return false
        await reconcile(missionId, toErrorMessage(error))
        return false
      } finally {
        await releaseWrite(missionId, token)
      }
    },
  }
  return controller

  /** A superseded request cannot release a newer writer after reconciliation. */
  async function releaseWrite(missionId: string, token: number) {
    if (writing.get(missionId) !== token) return
    writing.delete(missionId)
    if (token !== refreshToken && state.activeMissionId === missionId) await controller.refreshMission(missionId)
  }

  /** A refused write or lost reply can mean the visible roster is stale. Never repeat the write. */
  async function reconcile(missionId: string, message: string) {
    writing.delete(missionId)
    state = { ...state, saving: false, clearingSlot: null }
    const token = refreshToken + 1
    await controller.refreshMission(missionId)
    if (refreshToken !== token) return
    state = { ...state, error: message }
    publishRuntime()
  }

  /**
   * The failure note for one save or clear, with its mission's name fixed when the request
   * is made. A save is keyed by everything it recorded, so saving another aircraft or another
   * position never removes the warning about this one. `report` is for a request that failed:
   * the store may have saved it before the failure, so the note never says nothing changed.
   * `reportNotFound` is for a clear of an aircraft the store no longer holds, as when an earlier
   * clear was recorded and its answer lost. The note outlives that moment and the aircraft can be
   * saved again, so it says what the store answered then, never what the mission holds now.
   */
  function failureNote(
    action: 'save' | 'clear', missionId: string, slotKey: HelicopterSlotKey, callSign: string,
    saved?: Omit<UpsertHelicopterInput, 'mission_id'>,
  ): {
    readonly report: (reason: string) => void
    readonly reportNotFound: () => void
    readonly clear: () => void
  } {
    const key = JSON.stringify(['helicopter', action, missionId, slotKey, callSign, ...(saved === undefined ? [] : savedDetails(saved))])
    const missionName = dependencies.missionName(missionId)
    const add = (headline: string, detail: string) => dependencies.reportFailure({
      key, kind: 'helicopter', missionId, missionName, headline, subject: callSign, detail,
      message: `${headline}: "${callSign}". ${detail}`,
    })
    const change = saved === undefined
      ? 'Clearing this helicopter'
      : `Saving it at latitude ${saved.lat}, longitude ${saved.lon}`
    return {
      report: (reason) => add(
        action === 'save' ? 'Save not confirmed' : 'Clear not confirmed',
        `${change} failed (${reason}). It may or may not have been recorded. With its mission open, ${
          action === 'save' ? 'save its current position to be sure' : 'clear it again if it still shows and should be gone'}.`,
      ),
      reportNotFound: () => add(
        'Clear not confirmed',
        'At the time of this clear, it was not in the saved mission. An earlier clear may already have removed it. If it has not been saved again since, a marker still on the map is out of date until the mission is opened again or the app restarts.',
      ),
      clear: () => dependencies.clearFailure(key),
    }
  }

  function publishRuntime(): void {
    dependencies.applyRuntime(state)
  }
}

/** What a save records. A sighting time left alone is kept apart from one reset to now (null). */
function savedDetails(input: Omit<UpsertHelicopterInput, 'mission_id'>): readonly unknown[] {
  return [
    input.hex_id, input.lat, input.lon, input.altitude, input.speed, input.heading,
    input.last_update === undefined ? 'time left alone' : input.last_update,
  ]
}

function upsertHelicopter(
  helicopters: readonly Helicopter[],
  nextHelicopter: Helicopter,
): readonly Helicopter[] {
  const remaining = helicopters.filter(
    (entry) => entry.id !== nextHelicopter.id && entry.slot_key !== nextHelicopter.slot_key,
  )
  return sortHelicopters([...remaining, nextHelicopter])
}

function sortHelicopters(helicopters: readonly Helicopter[]): readonly Helicopter[] {
  const order: Record<HelicopterSlotKey, number> = {
    slot_1: 1,
    slot_2: 2,
    slot_3: 3,
    slot_4: 4,
  }
  return [...helicopters].sort((left, right) => order[left.slot_key] - order[right.slot_key])
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Helicopter operation failed.'
}
