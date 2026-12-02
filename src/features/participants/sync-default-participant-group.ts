import type { AppSettings } from '../settings/settings-types'
import { isSameTrackingConnection, trackingConnectionKeyOf } from '../settings/tracking-connection-key'
import type { DefaultGroupOptions } from './start-participant-runtime'

const SETTINGS_UPDATED_EVENT = 'sartracker:settings-updated'

/**
 * Keeps the Start step's team default group in line with Settings: applied
 * at startup and again whenever Settings is saved. Unreadable settings
 * pre-tick nothing, so the coordinator chooses explicitly [DON-296].
 */
export function syncDefaultParticipantGroup(
  runtime: { readonly setDefaultGroup: (groupId: string | null, name?: string | null, options?: DefaultGroupOptions) => void },
  loadSettings: () => Promise<AppSettings>,
  events: EventTarget,
): () => void {
  let generation = 0
  const refresh = () => {
    const current = ++generation
    void loadSettings()
      .then((settings) => {
        const group = settings.missionDefaults.defaultParticipantGroup ?? null
        if (group === null) return null
        // Ticked only on the server and account it was chosen on [DON-402].
        const sameConnection = group.connection !== undefined &&
          isSameTrackingConnection(group.connection, trackingConnectionKeyOf(settings.dataSource))
        return { group, chosenOnOtherConnection: !sameConnection }
      }, () => null)
      .then((resolved) => {
        if (current !== generation) return
        if (resolved === null) runtime.setDefaultGroup(null, null)
        else runtime.setDefaultGroup(resolved.group.groupId, resolved.group.name, { chosenOnOtherConnection: resolved.chosenOnOtherConnection })
      })
  }
  refresh()
  events.addEventListener(SETTINGS_UPDATED_EVENT, refresh)
  return () => {
    generation += 1
    events.removeEventListener(SETTINGS_UPDATED_EVENT, refresh)
  }
}
