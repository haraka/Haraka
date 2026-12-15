import type { AccountId } from 'haraka/core'

export interface NotifyLimits {
  /** Notifications one account's scripts may send in a window. */
  readonly perAccount: number
  readonly windowMs: number
}

/** About one notification a minute: enough for a person's mail, far too little for a script that mass-mails. */
export const DEFAULT_NOTIFY_LIMITS: NotifyLimits = { perAccount: 60, windowMs: 3_600_000 }

/** Counts an account's notification; false when its window is used up. */
export type NotifyLimiter = (account: AccountId) => boolean

/** Accounts whose windows are kept; the oldest go first. */
const MAX_ACCOUNTS = 10_000

/** Fixed windows per account, in this process: delivery and imapsieve share one, so a script cannot use both. */
export function createNotifyLimiter(limits: Partial<NotifyLimits> = {}, now: () => number = Date.now): NotifyLimiter {
  const { perAccount, windowMs } = { ...DEFAULT_NOTIFY_LIMITS, ...limits }
  const windows = new Map<AccountId, { start: number; count: number }>()
  return (account) => {
    const t = now()
    let w = windows.get(account)
    if (!w || t - w.start >= windowMs) {
      windows.delete(account)
      w = { start: t, count: 0 }
      windows.set(account, w)
      if (windows.size > MAX_ACCOUNTS) windows.delete(windows.keys().next().value as AccountId)
    }
    w.count++
    return w.count <= perAccount
  }
}
