import type { AccountId, Cancellable } from 'haraka/core'
import type { Command, CompiledScript } from '@haraka/sieve'
import type { StoreService } from '#store'
import { isSnoozedTarget } from '../jmap/mail/snooze.ts'

type Boxes = readonly { readonly name: string; readonly specialUse: readonly string[] }[]

/** Every `fileinto` of the commands, in blocks too, that names its mailbox or its special use in the script text. */
function* fileintos(commands: readonly Command[]): Generator<{ mailbox: string; specialUse: string | null }> {
  for (const c of commands) {
    if (c.command === 'fileinto') {
      if (typeof c.mailbox === 'string')
        yield { mailbox: c.mailbox, specialUse: typeof c.specialUse === 'string' ? c.specialUse : null }
    } else if (c.command === 'if') for (const b of c.branches) yield* fileintos(b.block)
    else if (c.command === 'foreverypart') yield* fileintos(c.block)
  }
}

/**
 * The mailbox a script files into that is the account's snoozed mailbox, or null. A name built at run time
 * (`fileinto "${folder}"`) cannot be seen here; delivery checks it again.
 */
export function snoozedFileinto(script: CompiledScript, boxes: Boxes): string | null {
  for (const f of fileintos(script.commands)) if (isSnoozedTarget(f.mailbox, f.specialUse, boxes)) return f.mailbox
  return null
}

/** The reason an account's script may not be stored or checked, in the words of a protocol reply; null to accept it. */
export type ScriptRefusal = (account: AccountId, script: CompiledScript, signal?: Cancellable) => Promise<string | null>

/** A script that files into the account's snoozed mailbox is refused: nothing but snoozing may fill it. */
export const refuseSnoozedFileinto =
  (store: Pick<StoreService, 'open' | 'ensureAccount'>): ScriptRefusal =>
  async (account, script, signal) => {
    // a script that files nowhere by a name in its text asks nothing of the mail store
    if (fileintos(script.commands).next().done) return null
    await store.ensureAccount(account, signal)
    const mail = await store.open(account, signal)
    try {
      const found = snoozedFileinto(script, await mail.mailboxes(signal))
      return found === null
        ? null
        : `fileinto "${found}" files mail into the Snoozed mailbox, which only snoozing fills; file into another folder`
    } finally {
      await mail.close()
    }
  }
