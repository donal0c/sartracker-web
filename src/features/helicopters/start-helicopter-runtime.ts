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
  readonly clearSlot: (slotKey: HelicopterSlotKey) => Promise<boolean>
}

const EMPTY_RUNTIME: HelicopterRuntimeState = {
  activeMissionId: null,
  helicopters: [],
  loading: false,
  saving: false,
  clearingSlot: null,
  error: null,
}

export async function startHelicopterRuntime(
  dependencies: StartHelicopterRuntimeDependencies,
): Promise<HelicopterRuntimeController> {
  let state: HelicopterRuntimeState = EMPTY_RUNTIME
  let refreshToken = 0

  publishRuntime()

  return {
    refreshMission: async (missionId) => {
      // Do not race a list read against this mission's pending write.
      if (state.saving && missionId === state.activeMissionId) return
      const token = ++refreshToken
      state = {
        ...state,
        activeMissionId: missionId,
        helicopters: missionId === state.activeMissionId ? state.helicopters : [],
        loading: missionId !== null,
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

      try {
        const helicopters = await dependencies.helicopterStore.listHelicopters(missionId)
        if (token !== refreshToken || state.activeMissionId !== missionId) {
          return
        }

        state = {
          ...state,
          helicopters: sortHelicopters(helicopters),
          loading: false,
          error: null,
        }
        publishRuntime()
      } catch (error) {
        if (token !== refreshToken || state.activeMissionId !== missionId) {
          return
        }

        state = {
          ...state,
          helicopters: [],
          loading: false,
          error: toErrorMessage(error),
        }
        publishRuntime()
      }
    },
    upsertSlot: async (input) => {
      const missionId = state.activeMissionId
      if (missionId === null || state.saving || state.loading) {
        return null
      }
      const token = refreshToken
      const note = failureNote('save', missionId, input.slot_key, input.call_sign)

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
        state = {
          ...state,
          saving: false,
          error: toErrorMessage(error),
        }
        publishRuntime()
        return null
      }
    },
    clearSlot: async (slotKey) => {
      if (state.saving || state.loading) {
        return false
      }
      const token = refreshToken

      const helicopter = state.helicopters.find((entry) => entry.slot_key === slotKey)
      if (helicopter === undefined) {
        return false
      }
      const note = failureNote('clear', helicopter.mission_id, slotKey, helicopter.call_sign)

      state = {
        ...state,
        saving: true,
        clearingSlot: slotKey,
        error: null,
      }
      publishRuntime()

      try {
        const didDelete = await dependencies.helicopterStore.deleteHelicopter(helicopter.id)
        if (!didDelete) note.report('it was not found in the saved mission')
        if (token !== refreshToken) return false
        if (didDelete) note.clear()
        state = {
          ...state,
          helicopters: didDelete
            ? state.helicopters.filter((entry) => entry.id !== helicopter.id)
            : state.helicopters,
          saving: false,
          clearingSlot: null,
          error: didDelete ? null : 'Could not clear this helicopter. Check the slot before trying again.',
        }
        publishRuntime()
        return didDelete
      } catch (error) {
        console.error('Helicopter clear failed', error)
        note.report(toErrorMessage(error))
        if (token !== refreshToken) return false
        state = {
          ...state,
          saving: false,
          clearingSlot: null,
          error: toErrorMessage(error),
        }
        publishRuntime()
        return false
      }
    },
  }

  /**
   * The failure note for one save or clear, with its mission's name fixed when the request
   * is made. Keyed by aircraft as well as slot, so another aircraft saved in the same slot
   * never removes the warning that this one was not.
   */
  function failureNote(action: 'save' | 'clear', missionId: string, slotKey: HelicopterSlotKey, callSign: string): {
    readonly report: (reason: string) => void
    readonly clear: () => void
  } {
    const key = `helicopter-${action}:${missionId}:${slotKey}:${callSign}`
    const missionName = dependencies.missionName(missionId)
    const headline = action === 'save' ? 'Not saved' : 'Not cleared'
    return {
      report: (reason) => {
        const detail = `The helicopter could not be ${action === 'save' ? 'saved' : 'cleared'} (${reason}). Nothing was changed.`
        dependencies.reportFailure({
          key, kind: 'helicopter', missionId, missionName, headline, subject: callSign, detail,
          message: `${headline}: "${callSign}". ${detail}`,
        })
      },
      clear: () => dependencies.clearFailure(key),
    }
  }

  function publishRuntime(): void {
    dependencies.applyRuntime(state)
  }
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
