import { ErrorReporting } from './error-reporting'
import { isElectronRuntimeAvailable } from '../../lib/desktop-runtime'
import { isTauriRuntimeAvailable } from '../../lib/tauri-runtime'
import type { AppSettingsDraft } from '../../features/settings/settings-types'
import {
  NumberField,
  SettingsGroup,
  TextField,
  ToggleField,
} from './settings-fields'
import {
  parseInteger,
  updateDraft,
  type SettingsDraftSetter,
  type SettingsValidationErrors,
} from '../../features/settings/settings-draft-edit'

type AdvancedSectionProps = {
  /** True while these settings need the passphrase. Error reporting stays open. */
  readonly locked: boolean
  readonly draft: AppSettingsDraft
  readonly setDraft: SettingsDraftSetter
  readonly validationErrors: SettingsValidationErrors
}

/**
 * Advanced: auto-save, where mission data and its backup are kept, the tracking cache,
 * replay defaults, and repair actions. These protect mission data or are
 * rarely changed, so they sit away from everyday settings [DON-343].
 */
export function AdvancedSection({ locked, draft, setDraft, validationErrors }: AdvancedSectionProps) {
  return (
    <>
      <div
        className="sar-inline-alert px-4 py-3 text-sm leading-relaxed"
        data-testid="settings-advanced-caution"
      >
        These settings protect mission data. Change them only when asked by support or your team lead.
      </div>

      <fieldset className="space-y-6" disabled={locked}>
        <SettingsGroup
          title="Auto-save and storage"
          description="How often the open mission is backed up, and where mission data and its backup copy are kept."
        >
          <div className="grid gap-4 md:grid-cols-2">
            <ToggleField
              checked={draft.missionDefaults.autoSaveEnabled}
              label="Auto-save enabled"
              testId="settings-auto-save-enabled"
              onChange={(checked) =>
                updateDraft(setDraft, (current) => ({
                  ...current,
                  missionDefaults: { ...current.missionDefaults, autoSaveEnabled: checked },
                }))
              }
            />
            <NumberField
              label="Auto-save interval (seconds)"
              testId="settings-auto-save-interval"
              value={String(draft.missionDefaults.autoSaveIntervalSeconds)}
              error={validationErrors.autoSaveIntervalSeconds}
              onChange={(value) =>
                updateDraft(setDraft, (current) => ({
                  ...current,
                  missionDefaults: {
                    ...current.missionDefaults,
                    autoSaveIntervalSeconds: parseInteger(value, current.missionDefaults.autoSaveIntervalSeconds),
                  },
                }))
              }
            />
          </div>
          <p className="sar-helper-text" data-testid="settings-storage-location">
            {isElectronRuntimeAvailable() || isTauriRuntimeAvailable()
              ? 'Mission data is kept in the SAR Tracker data folder on this computer. The automatic backup copy is kept in the same folder, so it does not protect against losing this computer or its disk. With Auto-save off, that copy is not kept up to date. Neither location can be changed here. To see the exact paths, open More → Diagnostics.'
              : 'Browser testing mode: mission data is kept only in this browser session. There is no backup copy. Do not use it for live incidents.'}
          </p>
        </SettingsGroup>

        <SettingsGroup
          title="Last known positions and replay"
          description="Keep the last good positions when Traccar is unreachable, and the default window for replaying past tracks."
        >
          <div className="grid gap-4 md:grid-cols-2">
            <ToggleField
              checked={draft.dataSource.trackingCacheEnabled}
              label="Keep last known positions"
              testId="settings-tracking-cache-enabled"
              onChange={(checked) =>
                updateDraft(setDraft, (current) => ({
                  ...current,
                  dataSource: { ...current.dataSource, trackingCacheEnabled: checked },
                }))
              }
            />
            <ToggleField
              checked={draft.dataSource.replayEnabled}
              label="Replay defaults enabled"
              testId="settings-replay-enabled"
              disabled={draft.dataSource.providerType !== 'traccar_http'}
              onChange={(checked) =>
                updateDraft(setDraft, (current) => ({
                  ...current,
                  dataSource: { ...current.dataSource, replayEnabled: checked },
                }))
              }
            />
          </div>
          {draft.dataSource.replayEnabled ? (
            <div className="grid gap-4 md:grid-cols-2">
              <TextField
                label="Replay start"
                testId="settings-replay-start"
                type="datetime-local"
                value={draft.dataSource.replayStart}
                error={validationErrors.replayStart}
                onChange={(value) =>
                  updateDraft(setDraft, (current) => ({
                    ...current,
                    dataSource: { ...current.dataSource, replayStart: value },
                  }))
                }
              />
              <NumberField
                label="Replay duration (hours)"
                testId="settings-replay-duration"
                value={String(draft.dataSource.replayDurationHours)}
                error={validationErrors.replayDurationHours}
                onChange={(value) =>
                  updateDraft(setDraft, (current) => ({
                    ...current,
                    dataSource: {
                      ...current.dataSource,
                      replayDurationHours: parseInteger(value, current.dataSource.replayDurationHours),
                    },
                  }))
                }
              />
            </div>
          ) : null}
        </SettingsGroup>
      </fieldset>

      <ErrorReporting />
      <SettingsGroup title="Repair" description="Reserved repair and support actions.">
        <button
          className="sar-button px-4 py-3 text-[11px] font-bold uppercase tracking-wider text-stone-500 disabled:opacity-45"
          data-testid="settings-repair-layer-structure"
          disabled
          type="button"
        >
          Repair Layer Structure (M21)
        </button>
      </SettingsGroup>
    </>
  )
}
