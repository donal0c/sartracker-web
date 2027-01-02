import type { LostHistory } from '../../shared/lost-history.mjs'
import { describeLostHistoryGap, showLostHistoryTime } from '../features/admin-sign-off/describe-lost-history'

/**
 * Says for good that a search was finished without some of its tracker history.
 * It cannot be dismissed, and never says that the app proved the loss [DON-220].
 */
export function LostHistoryWarning({ lostHistory }: { readonly lostHistory: LostHistory }) {
  const trackers = new Set(lostHistory.gaps.map((gap) => gap.deviceId)).size
  return (
    <div className="mt-3 shrink-0 border border-amber-400/50 bg-amber-950/50 p-3 text-[13px] text-amber-100" data-testid="lost-history-warning" role="note">
      <p className="font-semibold">
        {lostHistory.unreadable
          ? 'Some tracker history is missing from this search, and the record of what is missing cannot be read. Contact SAR Tracker support.'
          : `Tracker history is missing from this search for ${trackers} ${trackers === 1 ? 'tracker' : 'trackers'}. An empty stretch of track does not mean nobody was there.`}
      </p>
      {lostHistory.unreadable ? null : (
        <details className="mt-1">
          <summary className="cursor-pointer">What is missing, and who signed it off</summary>
          <div className="mt-2 max-h-40 space-y-2 overflow-y-auto">
            <ul className="space-y-0.5" data-testid="lost-history-gaps">
              {lostHistory.gaps.map((gap, index) => <li className="break-words" key={index}>{describeLostHistoryGap(gap)}</li>)}
            </ul>
            <p>Signed off by {lostHistory.adminName} on {showLostHistoryTime(lostHistory.recordedAt)}. This is their statement. SAR Tracker did not prove the loss.</p>
            <p className="whitespace-pre-wrap break-words">How it was confirmed: {lostHistory.confirmation}</p>
            <p className="whitespace-pre-wrap break-words">Reason: {lostHistory.reason}</p>
          </div>
        </details>
      )}
    </div>
  )
}
