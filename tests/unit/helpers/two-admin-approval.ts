import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { runWithClosedEditClaim } = require('../../../electron/closed-edit-authority.cjs') as {
  runWithClosedEditClaim<T>(claim: object | null, task: () => T): T
}

/** What two synthetic admins leave in a mission record. */
export function approvalOf(first = 'Duty Admin', second = 'Second Admin') {
  return {
    approvalId: randomUUID(),
    approvers: [first, second].map((admin_name, index) => ({
      admin_id: `synthetic-admin-${index + 1}`, admin_name, verified_at: '2027-01-02T12:00:00.000Z', enrolled_by: 'first_setup',
    })),
  }
}

/** Runs one request, on a store without approvals of its own, as if two synthetic admins had approved exactly it. */
export function asTwoAdmins<T>(task: () => T, options: { first?: string; reason?: string; onUse?: () => void } = {}): T {
  let used: Record<string, unknown> | undefined
  return runWithClosedEditClaim({
    claim: (scope: { kind: string; missionId: string }) => {
      options.onUse?.()
      return (used = {
        ...approvalOf(options.first), kind: scope.kind, scope, title: 'Synthetic change', lines: [], reason: options.reason ?? 'Synthetic correction.',
      })
    },
    claimed: (missionId: string) => (used?.scope as { missionId: string } | undefined)?.missionId === missionId ? used : undefined,
  }, task)
}

/** Runs one Finish as if one synthetic admin had signed off exactly the history missing now. */
export async function asLostHistorySigner<T>(missionId: string, store: object, task: () => Promise<T>): Promise<T> {
  const { missing, stamp } = await (store as { readMissingHistory(id: string): Promise<{ missing: Record<string, unknown>[], stamp: string }> }).readMissingHistory(missionId)
  const approval = approvalOf()
  return runWithClosedEditClaim({
    claim: (scope: { kind: string; stamp: string }) => scope.kind !== 'lost_history' || scope.stamp !== stamp ? null : {
      ...approval, approvers: approval.approvers.slice(0, 1), reason: 'Tracker deleted.',
      evidence: {
        confirmation: 'Rang the host.', comparedWith: ['6'], checkedAt: '2027-01-02T12:00:00.000Z',
        gaps: missing.map((gap) => ({ ...gap, answer: 'refused', listed: true, tries: 3, firstAt: '2027-01-02T11:40:00.000Z' })),
      },
    },
    claimed: () => undefined,
  }, task)
}

/**
 * Gives every later call on a store a two-admin approval of its own, for tests
 * about something other than who may change a closed search. An unlock is
 * approved by the admin it names.
 */
export function withTwoAdmins<T extends object>(store: T): T {
  const approved = new Proxy(store, {
    get(target, key, receiver) {
      const member = Reflect.get(target, key, receiver) as unknown
      if (typeof member !== 'function') return member
      return (...args: unknown[]) => asTwoAdmins(
        () => (member as (...input: unknown[]) => unknown).apply(target, args),
        { first: (args[0] as { admin_name?: string } | undefined)?.admin_name },
      )
    },
  })
  unapproved.set(approved, store)
  return approved
}

const unapproved = new WeakMap<object, object>()

/** The same store with no approval at all, for showing what is refused. */
export function withoutAdmins<T extends object>(store: T): T {
  return (unapproved.get(store) ?? store) as T
}
