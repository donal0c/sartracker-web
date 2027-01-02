import type { AdminReadiness } from '../features/admin-sign-off/use-admin-readiness'

/**
 * Says why no admin can sign yet, and leads to where one is set up. It only
 * says "none" once the desktop app has answered so [DON-281].
 */
export function AdminNotSetUpNotice({ readiness, busy, onOpenSettings, onRetry }: {
  readonly readiness: AdminReadiness
  readonly busy: boolean
  readonly onOpenSettings: () => void
  readonly onRetry: () => void
}) {
  if (readiness === 'ready') return null
  if (readiness === 'checking') return <p className="text-[12px] text-stone-300" role="status">Checking admin sign-off…</p>
  return (
    <div className="border border-amber-400/40 bg-amber-950/40 p-3 text-[12px] leading-relaxed text-amber-100" data-testid="admin-not-set-up" role="alert">
      <p className="font-semibold">{readiness === 'none' ? 'No admin is set up on this computer.' : 'Could not check admin sign-off.'}</p>
      <p className="mt-1">
        {readiness === 'none'
          ? 'One admin must sign this with their own passphrase. Set admins up in Settings → Mission defaults → Admin sign-off, then close Settings to return here. Anything you have typed is kept.'
          : 'If this continues, open Settings → Mission defaults → Admin sign-off to see why.'}
      </p>
      <button className="sar-button mt-2 px-3 py-2 text-[11px] font-bold uppercase tracking-wider disabled:opacity-40" data-testid="admin-not-set-up-action"
        disabled={busy} onClick={readiness === 'none' ? onOpenSettings : onRetry} type="button">
        {readiness === 'none' ? 'Open Admin Sign-off Settings' : 'Check again'}
      </button>
    </div>
  )
}
