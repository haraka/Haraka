import type { Mailbox } from './jmap/types.ts'

/** What the app icon's badge should do next. */
export type BadgeAction =
  | { readonly kind: 'set'; readonly count: number }
  | { readonly kind: 'clear' }
  | { readonly kind: 'leave' }

export interface BadgeInput {
  /** The Badging API exists on this device. */
  readonly supported: boolean
  /** The user's setting: show the count. */
  readonly enabled: boolean
  readonly signedIn: boolean
  /** The Inbox's unread emails; null when not known. */
  readonly unread: number | null
  /** What the badge shows after the last action; null when not known. */
  readonly shown: number | null
}

/** The unread emails of the user's own Inbox; null without one. Other folders and shared accounts do not count. */
export function inboxUnread(mailboxes: readonly Pick<Mailbox, 'role' | 'unreadEmails'>[]): number | null {
  return mailboxes.find((m) => m.role === 'inbox')?.unreadEmails ?? null
}

/**
 * Keeps the badge equal to the Inbox's unread count while the user is signed in and wants it; otherwise it is clear.
 * An unknown count changes nothing: a stale number is better than a wrong one.
 */
export function badgeAction({ supported, enabled, signedIn, unread, shown }: BadgeInput): BadgeAction {
  if (!supported) return { kind: 'leave' }
  if (!signedIn || !enabled || unread === 0) return shown === 0 ? { kind: 'leave' } : { kind: 'clear' }
  if (unread === null || unread === shown) return { kind: 'leave' }
  return { kind: 'set', count: unread }
}

/** The app icon of this device (`navigator` in a page or a service worker), a seam for tests. */
export interface BadgeDevice {
  readonly supported: boolean
  /** The user's setting. */
  enabled(): Promise<boolean>
  set(count: number): Promise<void>
  clear(): Promise<void>
}

/** Applies `action`; false when the device refused it (iOS rejects without the notification permission). */
export async function updateBadge(action: BadgeAction, device: BadgeDevice): Promise<boolean> {
  try {
    if (action.kind === 'set') await device.set(action.count)
    else if (action.kind === 'clear') await device.clear()
    return true
  } catch {
    return false
  }
}
