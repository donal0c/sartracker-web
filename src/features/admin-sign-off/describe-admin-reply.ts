import type { AdminAccessReply } from './admin-access-types'

/** Says what happened to an attempt and what to do next. */
export function describeAdminReply(reply: AdminAccessReply): string {
  switch (reply.code) {
    case 'wrong': return 'That is not correct. Check it and try again.'
    case 'wait': {
      const seconds = Math.ceil((reply.retryAfterMs ?? 1_000) / 1_000)
      return `Too many wrong attempts. Wait ${seconds} ${seconds === 1 ? 'second' : 'seconds'}, then try again.`
    }
    case 'weak': return 'Use at least 12 characters. A few unrelated words work well.'
    case 'shared': return 'Choose a different passphrase. This one is not personal to one admin.'
    case 'unchecked': return 'Could not check this against the settings passphrase, so nothing was accepted. Close Settings and try again.'
    case 'mismatch': return 'That does not match the code above. Check each character and type it again.'
    case 'expired': return 'This took too long, or something changed meanwhile. Nothing was saved. Start again.'
    case 'same': return 'That admin has already approved. A different admin must be the second.'
    case 'excluded': return 'An admin cannot approve their own reset. Choose someone else.'
    case 'confirmation': return 'Say how the loss was confirmed.'
    case 'no_admin': return 'No admin is set up on this computer. Open Settings, Mission defaults, Admin sign-off. Then come back here.'
    case 'reason': return 'Enter a reason.'
    case 'name': return 'Enter the admin’s full name.'
    case 'exists': return 'An admin with that name is already set up.'
    case 'full': return 'No more admins can be set up on this computer.'
    case 'too_few': return 'This needs two other admins who can still sign in. Without them, contact SAR Tracker support.'
    case 'not_allowed': return 'This is not allowed yet. For the first two admins, unlock protected settings first. After that, two admins must approve.'
    case 'damaged': return 'The admin sign-off files on this computer are missing or damaged. Contact SAR Tracker support.'
    case 'busy': return 'Another check is still running. Try again shortly.'
    case 'cancelled': return 'This ended while it was being checked. Nothing was saved. Try again.'
    case 'storage': return 'Could not confirm this on disk. Check free disk space, then try again. If a new passphrase was being set, try it first.'
    default: return 'Could not finish this. Close this window and try again.'
  }
}
