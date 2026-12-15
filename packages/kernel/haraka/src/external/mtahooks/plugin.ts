import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import {
  type Decision,
  definePluginFor,
  type EnhancedStatus,
  HARAKA_EXT,
  type HeaderEditor,
  type HeaderField,
  type HookRequest,
  type Logger,
  MTA_HOOKS_TERMINAL_ACTIONS,
  type MessageBody,
  type MtaHooksAction,
  type MtaHooksInboundStage,
  type Services,
  type Session,
  type SessionCtx,
  type Transaction,
  type TransactionCtx,
} from '#core'
import { Address as EmailAddress } from '@haraka/email-address'
import type { SmtpHooks } from '../../smtp/hooks.ts'
import { EXTERNAL_INI, type ExternalConfig, externalConfigSchema } from '../config.ts'
import { applyPatch, type PatchError } from './patch.ts'
import { Scanner, ScannerFailure } from './scanner.ts'
import { buildState } from './state.ts'
import { covers, invalidPatch, unsentRead } from './validate.ts'

type H = SmtpHooks<MessageBody>
type Ctx = SessionCtx<ExternalConfig>
type TxnCtx = TransactionCtx<ExternalConfig, MessageBody>
type Ext = Record<string, Record<string, unknown>>

/** The MTA caps `response.delayMs` (§5.9) below the 30 s phase deadline. */
const MAX_DELAY_MS = 25_000

interface Live {
  config: ExternalConfig
  /** The server's name, from its first session; '' until then. */
  me: string
  scanners: Map<string, Scanner>
}

/** Per server (its service registry), so two servers in one process never share a scanner. */
const live = new WeakMap<Services, Live>()

/**
 * The scanners of `config`. A reload keeps a scanner whose spec did not change and closes the others; their
 * replacements register on first use (§4.4).
 */
function reconcile(state: Live, config: ExternalConfig, log: Logger): void {
  const scanners = new Map<string, Scanner>()
  for (const spec of config.mtahooks) {
    const kept = state.scanners.get(spec.label)
    scanners.set(spec.label, kept && isDeepStrictEqual(kept.spec, spec) ? kept : new Scanner(spec, state.me, log))
  }
  for (const [label, s] of state.scanners) if (scanners.get(label) !== s) s.close().catch(() => undefined)
  state.config = config
  state.scanners = scanners
}

export function scannersOf(ctx: Ctx): Map<string, Scanner> {
  let state = live.get(ctx.services)
  if (state === undefined) {
    state = { config: ctx.config, me: '', scanners: new Map() }
    live.set(ctx.services, state)
    reconcile(state, ctx.config, ctx.log)
  }
  if (state.me === '') {
    state.me = ctx.session.local.host
    for (const s of state.scanners.values()) s.me = state.me
  }
  if (state.config !== ctx.config) reconcile(state, ctx.config, ctx.log)
  return state.scanners
}

/** What a transaction carries from stage to stage (§5.8, §6.4). */
interface Carried {
  ext: Ext
  action: 'accept' | 'quarantine' | 'discard'
  by: string
  /** Recipients a scanner discarded at the rcpt stage. */
  discarded: Set<string>
}

const sessionExt = new WeakMap<Session, Ext>()
const carried = new WeakMap<Transaction, Carried>()

function carriedOf(ctx: Ctx): Carried | null {
  const txn = (ctx as { txn?: Transaction | null }).txn
  if (txn == null) return null
  let c = carried.get(txn)
  if (c === undefined) {
    c = { ext: structuredClone(sessionExt.get(ctx.session) ?? {}), action: 'accept', by: 'mta', discarded: new Set() }
    carried.set(txn, c)
  }
  return c
}

const failure = (stage: MtaHooksInboundStage): Decision =>
  stage === 'connect' || stage === 'ehlo'
    ? {
        action: 'tempfail',
        code: 421,
        enhanced: '4.3.0',
        text: 'Temporary failure, closing connection',
        disconnect: true,
      }
    : { action: 'tempfail', code: 451, enhanced: '4.3.0', text: 'Temporary failure, try again later' }

const unfold = (raw: string) =>
  raw
    .replace(/\r?\n(?=[ \t])/g, '')
    .replace(/^[ \t]+/, '')
    .replace(/(?<![ \t])[ \t]+$/, '')

/** Removes exactly the field at `pos` (`HeaderEditor.remove` matches every field with that name and value). */
function removeAt(headers: HeaderEditor, pos: number): void {
  const all = [...headers.fields()]
  const f = all[pos] as HeaderField
  const value = unfold(f.raw)
  const same = (g: HeaderField) => g.name.toLowerCase() === f.name.toLowerCase() && unfold(g.raw) === value
  headers.remove(f.name, value)
  for (const [i, g] of all.entries()) {
    if (i !== pos && same(g)) headers.insert(i < pos ? i : i - 1, g.name, g.raw.replace(/^ /, ''))
  }
}

type Field = { readonly name: string; readonly value: string }
const sameField = (a: Field, b: Field) => a.name === b.name && a.value === b.value

/** Cells of the LCS table above which the diff matches greedily: the sender decides how many fields there are. */
const MAX_LCS_CELLS = 1 << 20

const fieldKey = (f: Field) => JSON.stringify([f.name, f.value])

type InsertFirst = (i: number, j: number) => boolean

function lcsChoice(before: readonly Field[], after: readonly Field[]): InsertFirst {
  const n = before.length
  const m = after.length
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      (lcs[i] as number[])[j] = sameField(before[i] as Field, after[j] as Field)
        ? ((lcs[i + 1] as number[])[j + 1] as number) + 1
        : Math.max((lcs[i + 1] as number[])[j] as number, (lcs[i] as number[])[j + 1] as number)
  return (i, j) => ((lcs[i] as number[])[j + 1] as number) >= ((lcs[i + 1] as number[])[j] as number)
}

/** Keeps an old field while the new list still holds an equal one further on; inserts a new field otherwise. */
function greedyChoice(before: readonly Field[], after: readonly Field[]): InsertFirst {
  const left = new Map<string, number>()
  for (const f of before) left.set(fieldKey(f), (left.get(fieldKey(f)) ?? 0) + 1)
  let consumed = 0
  return (i, j) => {
    for (; consumed < i; consumed++) {
      const key = fieldKey(before[consumed] as Field)
      left.set(key, (left.get(key) as number) - 1)
    }
    return !left.get(fieldKey(after[j] as Field))
  }
}

/**
 * Turns the header list a patch produced into edits. The common head and tail stay as they are; between them a
 * longest common subsequence keeps the untouched fields, or a greedy match when that table would be too large.
 */
export function applyHeaders(headers: HeaderEditor, before: readonly Field[], after: readonly Field[]): void {
  let start = 0
  while (start < before.length && start < after.length && sameField(before[start] as Field, after[start] as Field))
    start++
  let endBefore = before.length
  let endAfter = after.length
  while (
    endBefore > start &&
    endAfter > start &&
    sameField(before[endBefore - 1] as Field, after[endAfter - 1] as Field)
  ) {
    endBefore--
    endAfter--
  }
  const old = before.slice(start, endBefore)
  const next = after.slice(start, endAfter)
  const n = old.length
  const m = next.length
  const insertFirst = (n + 1) * (m + 1) <= MAX_LCS_CELLS ? lcsChoice(old, next) : greedyChoice(old, next)
  let i = 0
  let j = 0
  let pos = start
  while (i < n || j < m) {
    if (i < n && j < m && sameField(old[i] as Field, next[j] as Field)) {
      i++
      j++
      pos++
    } else if (j < m && (i === n || insertFirst(i, j))) {
      const f = next[j++] as Field
      headers.insert(pos++, f.name, f.value.replace(/^ /, ''))
    } else {
      removeAt(headers, pos)
      i++
    }
  }
}

/** A scanner's whole new message (§5.5): the header block through the header edits, the body replaced. */
function replaceMessage(ctx: TxnCtx, raw: Buffer): void {
  const end = raw.indexOf('\r\n\r\n')
  const fields = raw
    .subarray(0, end)
    .toString('utf8')
    .split(/\r\n(?![ \t])/)
    .map((line) => ({ name: line.slice(0, line.indexOf(':')), value: line.slice(line.indexOf(':') + 1) }))
  const current = ctx.headers.fields().map((f) => ({ name: f.name, value: f.raw }))
  applyHeaders(ctx.headers, current, fields)
  ;(ctx.txn.body as MessageBody).replaceBody(raw.subarray(end + 4))
}

const address = (a: string) => new EmailAddress(`<${a}>`) as never

function reply(state: HookRequest, stage: MtaHooksInboundStage): Decision | undefined {
  const r = state.response as { code: number; enhancedCode?: string | null; message: string }
  const cls = Math.floor(r.code / 100)
  const enhanced = (fallback: string) =>
    (r.enhancedCode?.startsWith(`${cls}.`) ? r.enhancedCode : fallback) as EnhancedStatus
  const text = r.message === '' ? undefined : r.message
  switch (state.action as MtaHooksAction) {
    case 'reject':
      if (stage === 'connect' && r.code !== 554)
        return { action: 'reject', code: 554, enhanced: '5.7.1', text: 'Service unavailable' }
      if (cls === 4)
        return { action: 'tempfail', code: r.code, enhanced: enhanced('4.7.1'), text: text ?? 'Try again later' }
      if (cls === 5) return { action: 'reject', code: r.code, enhanced: enhanced('5.7.1'), text: text ?? 'Rejected' }
      return { action: 'reject', code: 550, enhanced: '5.7.1', text: 'Rejected' }
    case 'disconnect':
      return r.code === 421
        ? { action: 'disconnect', code: 421, enhanced: enhanced('4.7.0'), text: text ?? 'Closing connection' }
        : { action: 'disconnect', code: 421, enhanced: '4.7.0', text: 'Closing connection' }
    default:
      return undefined
  }
}

/** The final state of a stage's chain applied to the session: edits, carried actions, the decision. */
async function apply(ctx: Ctx, stage: MtaHooksInboundStage, before: HookRequest, after: HookRequest) {
  const c = carriedOf(ctx)
  const ext = { ...((after.ext ?? {}) as Ext) }
  const findings = (ext[HARAKA_EXT]?.findings ?? {}) as Record<string, Record<string, unknown>>
  for (const [label, f] of Object.entries(findings)) {
    const had = (before.ext?.[HARAKA_EXT]?.findings as Record<string, unknown> | undefined)?.[label]
    if (f !== null && typeof f === 'object' && !Object.is(had, f)) ctx.results.add({ [label]: f })
  }
  ext[HARAKA_EXT] = { findings }
  if (c === null) sessionExt.set(ctx.session, ext)
  else c.ext = ext
  const txn = (ctx as { txn?: Transaction | null }).txn
  if (txn != null && after.envelope !== undefined && before.envelope !== undefined) {
    if (after.envelope.from.address !== before.envelope.from.address)
      txn.envelope.setMailFrom(address(after.envelope.from.address ?? ''))
    for (const [i, r] of after.envelope.to.entries()) {
      const was = before.envelope.to[i]
      if (was === undefined) txn.envelope.addRecipient(address(r.address))
      else if (r.status === 'discarded' && was.status !== 'discarded') c?.discarded.add(r.address)
    }
  }
  if (stage === 'data' && after.message !== undefined && before.message !== undefined)
    applyHeaders((ctx as TxnCtx).headers, before.message.headers, after.message.headers)
  if (stage === 'data' && typeof after.rawMessage === 'string' && after.rawMessage !== before.rawMessage)
    replaceMessage(ctx as TxnCtx, Buffer.from(after.rawMessage, 'base64'))
  const delay = Math.min(after.response?.delayMs ?? 0, MAX_DELAY_MS)
  // a session that went away ends the wait; the decision is then dropped
  if (delay > 0 && delay !== before.response?.delayMs)
    await sleep(delay, undefined, { signal: ctx.signal }).catch(() => undefined)
  const action = after.action as MtaHooksAction
  if (c !== null && (action === 'quarantine' || action === 'discard') && stage !== 'data') {
    if (stage === 'rcpt' && action === 'discard') c.discarded.add(after.envelope?.to.at(-1)?.address as string)
    else Object.assign(c, { action, by: after.decidedBy })
    return undefined
  }
  const refused = reply(after, stage)
  if (refused !== undefined || stage !== 'data') return refused
  return finish(ctx, action as 'accept' | 'quarantine' | 'discard', after.decidedBy as string)
}

/** Quarantine or discard of the message, after dropping the discarded recipients. */
function finish(ctx: Ctx, action: 'quarantine' | 'discard' | 'accept', by: string): Decision | undefined {
  const txn = (ctx as TxnCtx).txn
  const gone = carried.get(txn)?.discarded ?? new Set<string>()
  for (let i = txn.rcpts.length - 1; i >= 0; i--)
    if (gone.has((txn.rcpts[i] as { address: { address: string } }).address.address)) txn.envelope.removeRecipient(i)
  if (action === 'quarantine') return { action: 'quarantine', reason: `mtahooks ${by}` }
  if (action === 'discard' || (gone.size > 0 && txn.rcpts.length === 0))
    return { action: 'discard', reason: `mtahooks ${by}` }
  return undefined
}

async function runStage(ctx: Ctx, stage: MtaHooksInboundStage): Promise<Decision | undefined> {
  const scanners = [...scannersOf(ctx).values()].filter((s) =>
    s.spec.subscriptions.some((sub) => sub.stages.includes(stage)),
  )
  const c = carriedOf(ctx)
  if (scanners.length === 0) return stage === 'data' && c !== null ? finish(ctx, c.action, c.by) : undefined
  const raw = scanners.some((s) =>
    s.spec.subscriptions.some((sub) => sub.properties.some((p) => covers(p, ['rawMessage']) || p === '/')),
  )
  const initial = await buildState(ctx, {
    stage,
    timeoutMs: 0,
    action: stage === 'connect' || stage === 'ehlo' ? 'accept' : (c?.action ?? 'accept'),
    ext: c?.ext ?? sessionExt.get(ctx.session) ?? {},
    raw,
  })
  let state: HookRequest = { ...initial, decidedBy: c !== null && c.action !== 'accept' ? c.by : 'mta' }
  const before = state
  for (const scanner of scanners) {
    const sub = scanner.subscription(stage, state)
    if (sub === undefined) continue
    try {
      const patch = await scanner.invoke(state, sub, { requestId: randomUUID(), context: ctx.session.id }, ctx.signal)
      if (patch.length === 0) continue
      const unsent = unsentRead(patch, sub)
      if (unsent !== null) throw new ScannerFailure(`invalid patch: ${unsent}`)
      let next: HookRequest
      try {
        next = applyPatch(state, patch)
      } catch (err) {
        throw new ScannerFailure(`invalid patch: ${(err as PatchError).message}`)
      }
      const why = invalidPatch(state, next, sub, scanner.label)
      if (why !== null) throw new ScannerFailure(`invalid patch: ${why}`)
      if (next.action !== state.action) next = { ...next, decidedBy: scanner.label }
      if (next.envelope && state.envelope) {
        const was = state.envelope.to
        next = {
          ...next,
          envelope: {
            ...next.envelope,
            to: next.envelope.to.map((r, i) =>
              JSON.stringify(r) === JSON.stringify(was[i]) ? r : { ...r, decidedBy: scanner.label },
            ),
          },
        }
      }
      ctx.log.info(`mtahooks ${scanner.label} ${stage}: ${patch.length} change(s), action ${next.action}`)
      state = next
      if (MTA_HOOKS_TERMINAL_ACTIONS.has(state.action as MtaHooksAction)) break
    } catch (err) {
      ctx.results.add({ err: `${scanner.label} failed at ${stage}: ${(err as Error).message}` })
      if (sub.onFailure === 'tempfail') return failure(stage)
    }
  }
  return apply(ctx, stage, before, state)
}

/**
 * The MTA Hooks client (draft-degennaro-mta-hooks-02) at the inbound stages: every `[mtahooks.<label>]` of
 * external.ini, in file order, as one chain per stage. Each scanner gets the state its subscription covers, answers
 * with a JSON Patch that is checked against its grants (stricter-only unless `relax`), and the chain's final state
 * becomes the hook's decision and edits.
 */
export const mtaHooksPlugin = definePluginFor<H>()<ExternalConfig>({
  name: 'mtahooks',
  config: { file: EXTERNAL_INI, schema: externalConfigSchema },
  setup(env) {
    // built at boot so a `command` scanner starts now; it registers on first use, once a session names the server
    const state: Live = { config: env.config, me: '', scanners: new Map() }
    reconcile(state, env.config, env.log)
    live.set(env.services, state)
    env.onShutdown(async () => {
      for (const s of live.get(env.services)?.scanners.values() ?? []) await s.close()
    })
  },
  hooks: {
    connect: (ctx) => runStage(ctx, 'connect') as never,
    helo: (ctx) => runStage(ctx, 'ehlo') as never,
    ehlo: (ctx) => runStage(ctx, 'ehlo') as never,
    mail: (ctx) => runStage(ctx, 'mail') as never,
    rcpt: (ctx) => runStage(ctx, 'rcpt') as never,
    data_post: (ctx) => runStage(ctx, 'data') as never,
  },
})
