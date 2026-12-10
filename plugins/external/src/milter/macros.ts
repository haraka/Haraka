import type { Recipient, SessionCtx, Transaction } from '@haraka/core'

type Ctx = SessionCtx<unknown>
type Source = (ctx: Ctx, txn: Transaction | null, rcpt: Recipient | undefined) => string | number | null | undefined

/** The verified PTR name. The SMTP session reports a failed lookup in v3's words. */
const NO_PTR = new Set(['Unknown', 'NXDOMAIN', 'DNSERROR'])
export const ptrName = (remote: { readonly host: string | null }): string | null =>
  remote.host === null || NO_PTR.has(remote.host) ? null : remote.host

const domain = (address: string | undefined): string | undefined => address?.slice(address.lastIndexOf('@') + 1)

/** The Sendmail/Postfix macros Haraka can fill (Postfix MILTER_README, "Macros"). */
const SOURCES: Readonly<Record<string, Source>> = {
  j: (ctx) => ctx.session.local.host,
  _: (ctx) => `${ptrName(ctx.remote) ?? 'unknown'} [${ctx.remote.ip}]`,
  v: () => 'Haraka 4',
  '{daemon_name}': (ctx) => ctx.session.listener.name,
  '{daemon_addr}': (ctx) => ctx.session.local.ip,
  '{daemon_port}': (ctx) => ctx.session.local.port,
  '{if_name}': (ctx) => ctx.session.local.host,
  '{if_addr}': (ctx) => ctx.session.local.ip,
  '{client_addr}': (ctx) => ctx.remote.ip,
  '{client_port}': (ctx) => ctx.remote.port,
  '{client_name}': (ctx) => ptrName(ctx.remote) ?? 'unknown',
  '{client_ptr}': (ctx) => ptrName(ctx.remote) ?? 'unknown',
  '{tls_version}': (ctx) => ctx.session.tls?.version,
  '{cipher}': (ctx) => ctx.session.tls?.cipher,
  '{cert_subject}': (ctx) => ctx.session.tls?.peer?.subject,
  i: (_ctx, txn) => txn?.id,
  '{auth_type}': (ctx) => ctx.session.auth?.mechanism,
  '{auth_authen}': (ctx) => ctx.session.auth?.username,
  '{auth_author}': (ctx) => ctx.session.auth?.authzid,
  '{mail_addr}': (_ctx, txn) => txn?.mailFrom?.address,
  '{mail_host}': (_ctx, txn) => domain(txn?.mailFrom?.address || undefined),
  '{mail_mailer}': (_ctx, txn) => (txn?.mailFrom ? 'smtp' : undefined),
  '{rcpt_addr}': (_ctx, _txn, rcpt) => rcpt?.address.address,
  '{rcpt_host}': (_ctx, _txn, rcpt) => domain(rcpt?.address.address),
  '{rcpt_mailer}': (_ctx, _txn, rcpt) => (rcpt === undefined ? undefined : rcpt.scopeDomain ? 'local' : 'smtp'),
}

/** The named macros that have a value now; unknown names and empty values are left out, as Postfix does. */
export function macroValues(
  ctx: Ctx,
  names: readonly string[],
  extra: { readonly rcpt?: Recipient } = {},
): Map<string, string> {
  const txn = (ctx as { txn?: Transaction }).txn ?? ctx.session.transaction
  const out = new Map<string, string>()
  for (const name of names) {
    const v = SOURCES[name]?.(ctx, txn, extra.rcpt)
    if (v !== undefined && v !== null && v !== '') out.set(name, String(v))
  }
  return out
}
