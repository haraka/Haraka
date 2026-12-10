// Hook maps compose explicitly (decisions-needed #2).
import {
  type ContextKind,
  type DecideSpec,
  definePluginFor,
  type HarakaHooks,
  type ObserveSpec,
  reject,
  type SessionContext,
  type SessionCtx,
  type Session,
} from 'haraka'
import type { SmtpHooks } from '@haraka/smtp'

// A third-party protocol package (say POP3) brings its own context and hooks, and composes them with HarakaHooks.
interface Pop3Ctx<C> extends SessionCtx<C> {
  readonly mailboxSize: number
}
interface Pop3Context extends ContextKind<Pop3Ctx<unknown>, Session> {}
interface Pop3Hooks {
  pop3_retr: DecideSpec<Pop3Context, [msg: number], 'reject' | 'tempfail'>
  pop3_quit: ObserveSpec<Pop3Context>
}

const definePop3Plugin = definePluginFor<HarakaHooks & Pop3Hooks>()

export const pop3 = definePop3Plugin({
  name: 'pop3-limit',
  hooks: {
    pop3_retr(ctx, msg) {
      if (msg > ctx.mailboxSize) return reject(550, '5.7.1', 'no such message')
    },
    connect(ctx) {
      ctx.log.info(ctx.remote.ip)
    },
  },
})

// @ts-expect-error a POP3 decide hook may not accept
export const badPop3 = definePop3Plugin({ name: 'p', hooks: { pop3_retr: () => ({ action: 'accept' }) } })

// A map that defines an existing name differently cannot be composed.
interface Clashing {
  connect: ObserveSpec<SessionContext>
}
// @ts-expect-error `connect` is a decide hook in SmtpHooks and an observe hook here
interface Composed extends SmtpHooks, Clashing {}
export type { Composed }
