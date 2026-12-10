import type { HookInfo } from '@haraka/core'
import { type DeliverHooks, deliverHookTable } from '@haraka/deliver'
import type { ImipHooks } from '@haraka/groupware'
import type { ImapHooks } from '@haraka/imap'
import type { StoreHooks } from '@haraka/store'
import type { HarakaHooks } from 'haraka'
import { REFUSE, targetHook, VERDICT } from 'haraka/extension'

/** Every hook a suite server fires: the MTA's and those of IMAP, the store, local delivery and iMIP. */
export interface SuiteHooks extends HarakaHooks, ImapHooks, StoreHooks, DeliverHooks, ImipHooks {}

/** The hook-table entries the suite adds to haraka's. */
export const suiteHookTable: Readonly<Record<Exclude<keyof SuiteHooks, keyof HarakaHooks>, HookInfo<never>>> = {
  imap_connect: targetHook('decide', VERDICT),
  imap_auth: targetHook('decide', VERDICT),
  imap_capabilities: targetHook('transform', []),
  imap_command: targetHook('decide', [...REFUSE, 'reply']),
  imap_append: targetHook('decide', ['reject', 'tempfail']),
  imap_disconnect: targetHook('observe'),
  message_appended: targetHook('observe'),
  flags_changed: targetHook('observe'),
  message_moved: targetHook('observe'),
  message_expunged: targetHook('observe'),
  mailbox_changed: targetHook('observe'),
  ...(deliverHookTable as unknown as Record<keyof DeliverHooks, HookInfo<never>>),
  // the scheduling service's hooks: the target is an ImipEvent, whose `account` the log lines carry
  imip_send: targetHook('transform', ['discard', 'reject']),
  imip_sent: targetHook('observe'),
  imip_receive: targetHook('decide', ['accept', 'discard']),
  imip_received: targetHook('observe'),
}
