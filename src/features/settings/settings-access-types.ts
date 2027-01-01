/** Local settings protection as the desktop app reports it [DON-219]. */
export type SettingsAccessStatus = {
  /** `error` is added by the window when the desktop app gives no answer. */
  readonly state: 'unconfigured' | 'locked' | 'unlocked' | 'damaged' | 'error'
  readonly expiresInMs?: number
  /** True when one of the stored copies could not be written or repaired. */
  readonly copyWarning?: boolean
}

export type SettingsAccessAction =
  | { readonly action: 'lock' | 'touch' }
  | { readonly action: 'unlock' | 'beginSetup', readonly passphrase: string }
  | { readonly action: 'beginRecovery', readonly passphrase: string, readonly recoveryCode: string }
  | { readonly action: 'confirm', readonly ticket: string, readonly recoveryCode: string }

export type SettingsAccessReply = SettingsAccessStatus & {
  readonly code?: 'done' | 'confirm' | 'wrong' | 'wait' | 'weak' | 'exists' | 'missing' | 'damaged'
    | 'mismatch' | 'expired' | 'busy' | 'cancelled' | 'storage' | 'invalid' | 'failed'
  readonly retryAfterMs?: number
  readonly ticket?: string
  readonly recoveryCode?: string
}
