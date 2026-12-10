import { type Reply, reject, type Session, tempfail } from '@haraka/core'
import { SmtpClient } from '@haraka/outbound'
import { definePlugin } from './define.ts'
import { failed, type Outcome, openDownstream } from './downstream.ts'
import { type ForwardConfig, forwardSchema } from './smtp-forward.ts'

const path = (raw: string) => ({ raw, utf8: /\P{ASCII}/u.test(raw) })

const refuse = (reply: Reply) =>
  reply.code < 500
    ? tempfail(reply.code, reply.enhanced ?? '4.4.0', reply.lines)
    : reject(reply.code, reply.enhanced ?? '5.0.0', reply.lines)

const verdict = (out: Outcome) => (out.ok ? undefined : refuse(out.reply))

/** The reply as an Outcome: a code of 400 or more refuses. */
const outcome = (reply: Reply): Outcome =>
  reply.code < 400 ? { ok: true, reply } : { ok: false, temporary: reply.code < 500, reply }

/**
 * Native `queue/smtp_proxy` (v3 semantics, smtp_proxy.ini `[main]` and `[tls]`): the downstream connection opens at
 * MAIL FROM and each command goes on as the client's arrives, so the client sees the downstream verdict on MAIL, on
 * each accepted RCPT (rcpt_ok), on DATA and after the message. The connection closes when the transaction ends (after
 * the message, on RSET or any other reset), on QUIT and disconnect.
 */
export function smtpProxyPlugin() {
  const open = new WeakMap<Session, SmtpClient>()
  const release = (session: Session) => {
    void open.get(session)?.quit()
    open.delete(session)
  }
  /** A refused RCPT leaves the downstream transaction open (v3: "errors are OK for rcpt, but nothing else"). */
  const step = async (session: Session, send: (c: SmtpClient) => Promise<Reply>, keepOnRefusal = false) => {
    const client = open.get(session)
    if (client === undefined) return
    const out = await send(client).then(outcome, failed)
    if (!out.ok && !(keepOnRefusal && !client.closed)) release(session)
    return out
  }
  return definePlugin<ForwardConfig>({
    name: 'queue/smtp_proxy',
    config: { file: 'smtp_proxy.ini', schema: forwardSchema },
    hooks: {
      async mail(ctx, from) {
        release(ctx.session)
        const r = ctx.config.main
        if (ctx.session.relaying && !r.enable_outbound) return
        ctx.log.info(`forwarding to ${r.host}:${r.port}`)
        const client = await openDownstream(ctx.config, r, { helo: ctx.session.local.host, log: ctx.log })
        if (!(client instanceof SmtpClient)) return verdict(client)
        open.set(ctx.session, client)
        const out = await step(ctx.session, (c) => c.command({ verb: 'MAIL', from: path(from.address), params: {} }))
        return verdict(out as Outcome)
      },
      async rcpt_ok(ctx, rcpt) {
        const out = await step(
          ctx.session,
          (c) => c.command({ verb: 'RCPT', to: path(rcpt.address.address), params: {} }),
          true,
        )
        return out && verdict(out)
      },
      async data(ctx) {
        const out = await step(ctx.session, (c) => c.command({ verb: 'DATA' }))
        return out && verdict(out)
      },
      queue: (ctx) => proxyQueue(ctx.session, ctx.txn.id, ctx.txn.body, step, release),
      queue_outbound: (ctx) => proxyQueue(ctx.session, ctx.txn.id, ctx.txn.body, step, release),
      rset: (ctx) => release(ctx.session),
      // EHLO, HELO, STARTTLS, AUTH and every refusal end the transaction without an RSET
      reset_transaction: (ctx) => release(ctx.session),
      quit: (ctx) => release(ctx.session),
      disconnect: (ctx) => release(ctx.session),
    },
  })
}

async function proxyQueue(
  session: Session,
  id: string,
  body: { stream(): ReadableStream<Uint8Array> } | null,
  step: (s: Session, send: (c: SmtpClient) => Promise<Reply>) => Promise<Outcome | undefined>,
  release: (s: Session) => void,
) {
  const out = await step(session, (c) => c.data((body as { stream(): ReadableStream<Uint8Array> }).stream()))
  if (out === undefined) return
  release(session)
  if (!out.ok) return refuse(out.reply)
  return { id, text: out.reply.lines.join(' ') }
}
