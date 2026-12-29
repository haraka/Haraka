import type { BanService } from 'haraka/ban'
import os from 'node:os'
import {
  type AuthIdentity,
  type AccountId,
  type BlobId,
  type CommandId,
  type LogContext,
  type MailboxId,
  publishDiagnostic,
  type TlsInfo,
  type Uid,
} from 'haraka/core'
import type { AuthFailureReason, AuthResult, SaslContext, SaslExchange, SaslService, SaslStep } from '#auth'
import { type AccountStore, type ChangeOrigin, type MessageMeta, type StoreService, StoreError, uidSet } from '#store'
import { surrogateReplacements, surrogateSize, surrogateSlice } from '#store/surrogate'
import type { DriverConnection } from 'haraka/wire'
import type { Pop3Command, Pop3Reply } from './ast.ts'
import type { Pop3Config } from './config.ts'
import type { Pop3Event, Pop3Input } from './engine.ts'

export type Pop3State = 'authorization' | 'transaction' | 'update'

/** State shared by every POP3 listener of one service. */
export interface Pop3Shared {
  /** Accounts with a live TRANSACTION, for `exclusive`. */
  readonly accounts: Set<AccountId>
  readonly ips: Map<string, number>
}

export const createPop3Shared = (): Pop3Shared => ({ accounts: new Set(), ips: new Map() })

export interface Pop3SessionOptions {
  readonly sasl: SaslService
  readonly store: StoreService
  readonly config: Pop3Config
  /** The listener can upgrade with STLS (a plaintext listener behind a STARTTLS-capable driver). */
  readonly starttls: boolean
  readonly shared: Pop3Shared
  /** Auto-ban (07 §4.3): a banned IP is refused at connect; the SASL service records the failures. */
  readonly ban?: BanService
}

interface MaildropMessage {
  readonly uid: Uid
  readonly size: number
  readonly blob: BlobId
}

/** The INBOX as it was at login (RFC 1939 §5): message numbers index `messages` and never shift. */
interface Maildrop {
  readonly account: AccountId
  readonly store: AccountStore
  /** Null when the account has no INBOX: an empty maildrop. */
  readonly inbox: MailboxId | null
  readonly uidValidity: number
  readonly messages: readonly MaildropMessage[]
  readonly deleted: Set<number>
}

type Answer = Pop3Input | null

const ok = (text: string): Pop3Input => ({ type: 'reply', reply: { ok: true, text } })
const err = (text: string, code?: Pop3Reply['code']): Pop3Input => ({
  type: 'reply',
  reply: code ? { ok: false, code, text } : { ok: false, text },
})
const closeWith = (reply: Pop3Reply): Pop3Input => ({ type: 'close', reply })
const TEMP_FAILURE = err('Temporary failure, try again later', 'SYS/TEMP')
const NO_SUCH_MESSAGE = err('No such message')
/** RFC 4013 §2.3 prohibited output: control, private use, surrogate, non-character and display-changing code points. */
const PROHIBITED_CREDENTIAL =
  /[\p{Cc}\p{Co}\p{Cs}\p{Noncharacter_Code_Point}\u{FFF9}-\u{FFFD}\u{2FF0}-\u{2FFB}\u200E\u200F\u202A-\u202E\u206A-\u206F\u{E0001}\u{E0020}-\u{E007F}]/u
const PASSWORD_MECHANISMS = new Set(['PLAIN', 'LOGIN'])
/** RFC 4648 base64, padded; RFC 5034 §4 responses carry nothing else. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Logged form of a command line: never a password or SASL data. */
function describe(command: Pop3Command): string {
  switch (command.name) {
    case 'USER':
      return `USER ${command.user}`
    case 'PASS':
      return 'PASS ****'
    case 'AUTH':
      return `AUTH${command.mechanism ? ` ${command.mechanism}` : ''}${command.initial === null ? '' : ' ****'}`
    case 'LIST':
    case 'UIDL':
      return command.msg === null ? command.name : `${command.name} ${command.msg}`
    case 'RETR':
    case 'DELE':
      return `${command.name} ${command.msg}`
    case 'TOP':
      return `TOP ${command.msg} ${command.lines}`
    default:
      return command.name
  }
}

function octets(messages: readonly MaildropMessage[]): number {
  let n = 0
  for (const m of messages) n += m.size
  return n
}

/**
 * One POP3 session (RFC 1939): AUTHORIZATION, then TRANSACTION over a snapshot of INBOX, then UPDATE at QUIT, which
 * expunges exactly the messages this session deleted. A dropped connection never reaches UPDATE (§6).
 */
export class Pop3Session {
  readonly #conn: DriverConnection<Pop3Input>
  readonly #opts: Pop3SessionOptions
  #state: Pop3State = 'authorization'
  #tls: TlsInfo | null
  #user: string | null = null
  /** RFC 6856 §2.1: messages are sent as stored; otherwise as the RFC 6858 surrogate. */
  #utf8 = false
  #exchange: SaslExchange | null = null
  /** SASL success with additional data (RFC 5034 §4): sent as a challenge, the client's empty line completes it. */
  #pending: AuthIdentity | null = null
  #maildrop: Maildrop | null = null
  #commands = 0
  #bad = 0
  #authFailures = 0
  #context: Partial<LogContext> = {}

  constructor(conn: DriverConnection<Pop3Input>, opts: Pop3SessionOptions) {
    this.#conn = conn
    this.#opts = opts
    this.#tls = conn.info.tls
  }

  async greet(): Promise<void> {
    const verdict = await this.#opts.ban?.isBanned(this.#conn.info.remote.ip, this.#conn.signal)
    if (verdict?.banned) {
      this.#conn.log.notice(`refused banned ${this.#conn.info.remote.ip}${verdict.reason ? `: ${verdict.reason}` : ''}`)
      publishDiagnostic('haraka:listener:refused', { protocol: 'pop3', reason: 'banned' })
      this.#conn.submit(closeWith({ ok: false, code: 'SYS/TEMP', text: 'Too many failures; try again later' }))
      return
    }
    this.#conn.submit(ok(this.#opts.config.main.greeting))
  }

  async handle(ev: Pop3Event): Promise<void> {
    const answer = await this.#answer(ev)
    if (answer) this.#conn.submit(answer)
  }

  async #answer(ev: Pop3Event): Promise<Answer> {
    switch (ev.type) {
      case 'command': {
        this.#next(describe(ev.command))
        const started = performance.now()
        const answer = await this.#command(ev.command).catch((error: unknown) => this.#failed(error))
        this.#answered(ev.command.name, answer, started)
        return answer
      }
      case 'invalid': {
        this.#next(ev.error.keyword || '(empty line)')
        const unknown = ev.error.kind === 'unknown-command'
        const answer = this.#badCommand(unknown ? 'Unknown command' : `Syntax: ${ev.error.message}`)
        // an unknown keyword is the client's own text, which the command metric must not take as a label
        this.#answered(unknown ? 'other' : ev.error.keyword, answer, performance.now())
        return answer
      }
      case 'line-too-long':
        if (this.#exchange) return this.#authFailed('malformed', 'Authentication response too long')
        this.#next('(line too long)')
        return this.#badCommand('Line too long')
      case 'auth-response':
        try {
          return await this.#authResponse(ev.response)
        } catch (error) {
          this.#exchange = null
          return this.#failed(error)
        }
      case 'tls':
        this.#tls = ev.tls
        // RFC 2595 §4: the client forgets what it learned before TLS; so does the server
        this.#user = null
        return null
      case 'timeout':
        this.#conn.log.notice(`autologout after ${ev.timer} timer; no UPDATE`)
        return null
      case 'closed':
        await this.#end()
        return null
    }
  }

  /** Releases the maildrop; runs on the engine's `closed` event, after any command still in flight. */
  async #end(): Promise<void> {
    this.#exchange?.abort()
    const drop = this.#maildrop
    if (!drop) return
    if (this.#state === 'transaction')
      this.#conn.log.info(`disconnected without QUIT; ${drop.deleted.size} deletions discarded`)
    if (this.#opts.config.main.exclusive) this.#opts.shared.accounts.delete(drop.account)
    await drop.store.close()
  }

  /** One POP3 command answered: `ok`, `err` (a `-ERR`), `challenge` (SASL), or `none` (nothing went back). */
  #answered(command: string, answer: Answer, started: number): void {
    const status =
      answer === null
        ? 'none'
        : answer.type === 'challenge'
          ? 'challenge'
          : answer.type === 'starttls' || answer.type === 'authenticated'
            ? 'ok'
            : answer.reply.ok
              ? 'ok'
              : 'err'
    publishDiagnostic('haraka:command', {
      protocol: 'pop3',
      command,
      status,
      durationMs: performance.now() - started,
      session: this.#conn.id,
      txn: null,
    })
  }

  #next(logged: string): void {
    this.#commands++
    this.#rebind({ cmd_id: `${this.#conn.id}.${this.#commands}` as CommandId })
    this.#conn.log.debug(`command ${logged}`)
  }

  #rebind(context: Partial<LogContext>): void {
    this.#context = { ...this.#context, ...context }
    this.#conn.rebind(this.#context)
  }

  #failed(error: unknown): Pop3Input {
    this.#conn.log.error('command failed', error instanceof Error ? error : new Error(String(error)))
    return TEMP_FAILURE
  }

  #badCommand(text: string): Pop3Input {
    this.#bad++
    if (this.#bad >= this.#opts.config.limits.max_bad_commands) {
      this.#conn.log.notice(`closing after ${this.#bad} bad commands`)
      return closeWith({ ok: false, text: 'Too many bad commands' })
    }
    return err(text)
  }

  get #saslContext(): SaslContext {
    return {
      protocol: 'pop3',
      remoteIp: this.#conn.info.remote.ip,
      tls: this.#tls,
      service: 'pop',
      host: this.#opts.config.main.hostname ?? os.hostname(),
      sessionId: this.#conn.id,
    }
  }

  /** USER/PASS and the password mechanisms wait for TLS unless `login_requires_tls = false`. */
  get #passwordsAllowed(): boolean {
    return this.#tls !== null || !this.#opts.config.main.login_requires_tls
  }

  get #stlsOffered(): boolean {
    return this.#opts.starttls && this.#opts.config.main.stls && this.#tls === null && !this.#utf8
  }

  #mechanisms(): string[] {
    return this.#opts.sasl
      .mechanisms(this.#saslContext)
      .filter((m) => this.#passwordsAllowed || !PASSWORD_MECHANISMS.has(m.toUpperCase()))
  }

  async #command(command: Pop3Command): Promise<Answer> {
    if (command.name === 'CAPA') return this.#capa()
    if (command.name === 'QUIT') return this.#quit()
    if (command.name === 'LAST') return err('LAST is not supported (removed by RFC 1725)')
    if (this.#state === 'authorization') return this.#authorization(command)
    return this.#transaction(command, this.#maildrop as Maildrop)
  }

  #capa(): Pop3Input {
    const lines = ['TOP', 'UIDL', 'RESP-CODES', 'AUTH-RESP-CODE', 'PIPELINING']
    const usernames = this.#state === 'authorization' && this.#passwordsAllowed
    lines.push(usernames ? 'UTF8 USER' : 'UTF8')
    if (this.#state === 'authorization') {
      if (this.#passwordsAllowed) lines.push('USER')
      const mechanisms = this.#mechanisms()
      if (mechanisms.length) lines.push(`SASL ${mechanisms.join(' ')}`)
      if (this.#stlsOffered) lines.push('STLS')
    }
    const implementation = this.#opts.config.main.implementation
    if (implementation) lines.push(`IMPLEMENTATION ${implementation}`)
    return { type: 'multiline', reply: { ok: true, text: 'Capability list follows' }, lines }
  }

  async #authorization(command: Pop3Command): Promise<Answer> {
    switch (command.name) {
      case 'USER':
        if (!this.#passwordsAllowed) return err('USER needs TLS; use STLS first')
        if (PROHIBITED_CREDENTIAL.test(command.user)) return err('The user name has a character that is not allowed')
        this.#user = command.user
        return ok('Send PASS')
      case 'PASS': {
        const user = this.#user
        if (user === null) return this.#badCommand('USER first')
        this.#user = null
        if (!this.#passwordsAllowed) return err('PASS needs TLS; use STLS first')
        if (PROHIBITED_CREDENTIAL.test(command.password)) return err('The password has a character that is not allowed')
        const result: AuthResult = await this.#opts.sasl.verifyPassword(
          user,
          command.password,
          this.#saslContext,
          this.#conn.signal,
        )
        if (!result.ok) return this.#authFailed(result.reason, `authentication failed for ${user}`)
        return this.#login(result.identity)
      }
      case 'AUTH':
        return this.#auth(command.mechanism, command.initial)
      case 'UTF8':
        this.#utf8 = true
        return ok('UTF-8 mode on')
      case 'STLS':
        if (this.#utf8) return err('STLS is not allowed after UTF8')
        if (!this.#stlsOffered) return err(this.#tls ? 'Already using TLS' : 'STLS is not available')
        this.#conn.log.debug('STLS: starting TLS')
        return { type: 'starttls', reply: { ok: true, text: 'Begin TLS negotiation' } }
      case 'APOP':
        return err('APOP is not supported')
      default:
        return this.#badCommand(`${command.name} is not valid before authentication`)
    }
  }

  async #auth(mechanism: string | null, initial: string | null): Promise<Answer> {
    const mechanisms = this.#mechanisms()
    if (mechanism === null)
      return { type: 'multiline', reply: { ok: true, text: 'SASL mechanisms follow' }, lines: mechanisms }
    const exchange = mechanisms.includes(mechanism) ? this.#opts.sasl.start(mechanism, this.#saslContext) : null
    if (!exchange) return err('Unrecognized authentication type')
    this.#exchange = exchange
    if (initial !== null && !BASE64.test(initial))
      return this.#authFailed('malformed', 'initial response is not base64')
    return this.#step(await exchange.step(initial === null ? null : Buffer.from(initial, 'base64'), this.#conn.signal))
  }

  async #authResponse(response: string): Promise<Answer> {
    const exchange = this.#exchange as SaslExchange
    if (response === '*') {
      exchange.abort()
      this.#exchange = null
      this.#pending = null
      this.#conn.log.info('AUTH cancelled by the client')
      return err('Authentication cancelled')
    }
    if (this.#pending) {
      const identity = this.#pending
      this.#pending = null
      this.#exchange = null
      return response === '' ? this.#login(identity) : this.#authFailed('malformed', 'unexpected data after success')
    }
    if (!BASE64.test(response)) return this.#authFailed('malformed', 'response is not base64')
    return this.#step(await exchange.step(Buffer.from(response, 'base64'), this.#conn.signal))
  }

  async #step(step: SaslStep): Promise<Answer> {
    switch (step.type) {
      case 'challenge':
        return { type: 'challenge', data: step.data }
      case 'success':
        if (step.data?.length) {
          this.#pending = step.identity
          return { type: 'challenge', data: step.data }
        }
        this.#exchange = null
        return this.#login(step.identity)
      case 'failure':
        return this.#authFailed(step.reason, 'SASL authentication failed')
    }
  }

  /** RFC 3206: [AUTH] blames the credentials, [SYS/TEMP] and [SYS/PERM] the server or the account. */
  #authFailed(reason: AuthFailureReason, logged: string): Pop3Input {
    this.#exchange?.abort()
    this.#exchange = null
    this.#pending = null
    this.#authFailures++
    this.#conn.log.info(`${logged} (${reason})`)
    const reply: Pop3Reply =
      reason === 'temporary'
        ? { ok: false, code: 'SYS/TEMP', text: 'Temporary authentication failure' }
        : reason === 'disabled'
          ? { ok: false, code: 'SYS/PERM', text: 'Account disabled' }
          : reason === 'malformed'
            ? { ok: false, code: 'AUTH', text: 'Malformed authentication data' }
            : { ok: false, code: 'AUTH', text: 'Authentication failed' }
    if (this.#authFailures >= this.#opts.config.limits.max_auth_failures) {
      this.#conn.log.notice(`closing after ${this.#authFailures} authentication failures`)
      return closeWith(reply)
    }
    return { type: 'reply', reply }
  }

  async #login(identity: AuthIdentity): Promise<Answer> {
    const account = identity.account
    if (account === null) {
      this.#conn.log.info(`${identity.username} has no mail account`)
      return err('No mailbox for this user', 'SYS/PERM')
    }
    const shared = this.#opts.shared
    const exclusive = this.#opts.config.main.exclusive
    if (exclusive && shared.accounts.has(account)) {
      this.#conn.log.info(`maildrop of ${account} is in use`)
      return err('Maildrop is in use by another session', 'IN-USE')
    }
    if (exclusive) shared.accounts.add(account)
    let drop: Maildrop
    try {
      drop = await openMaildrop(this.#opts.store, account, this.#conn.signal)
    } catch (error) {
      if (exclusive) shared.accounts.delete(account)
      throw error
    }
    this.#maildrop = drop
    this.#state = 'transaction'
    this.#rebind({ account })
    this.#conn.log.info(
      `login ${identity.username} via ${identity.mechanism}: ${drop.messages.length} messages, uidvalidity ${drop.uidValidity}`,
    )
    this.#conn.submit({ type: 'authenticated' })
    return ok(`Maildrop has ${drop.messages.length} messages (${octets(drop.messages)} octets)`)
  }

  #live(drop: Maildrop): MaildropMessage[] {
    return drop.messages.filter((_, i) => !drop.deleted.has(i + 1))
  }

  /** The message numbered `msg`, unless out of range or deleted in this session. */
  #message(drop: Maildrop, msg: number): MaildropMessage | null {
    return drop.deleted.has(msg) ? null : (drop.messages[msg - 1] ?? null)
  }

  async #transaction(command: Pop3Command, drop: Maildrop): Promise<Answer> {
    switch (command.name) {
      case 'STAT': {
        const live = this.#live(drop)
        return ok(`${live.length} ${octets(live)}`)
      }
      case 'LIST':
      case 'UIDL': {
        const value = (m: MaildropMessage) => (command.name === 'LIST' ? `${m.size}` : `${drop.uidValidity}.${m.uid}`)
        if (command.msg !== null) {
          const m = this.#message(drop, command.msg)
          return m ? ok(`${command.msg} ${value(m)}`) : NO_SUCH_MESSAGE
        }
        const lines: string[] = []
        for (const [i, m] of drop.messages.entries()) if (!drop.deleted.has(i + 1)) lines.push(`${i + 1} ${value(m)}`)
        const live = this.#live(drop)
        return {
          type: 'multiline',
          reply: { ok: true, text: `${live.length} messages (${octets(live)} octets)` },
          lines,
        }
      }
      case 'RETR':
      case 'TOP':
        return this.#retrieve(drop, command.msg, command.name === 'TOP' ? command.lines : undefined)
      case 'DELE':
        if (!this.#message(drop, command.msg)) return NO_SUCH_MESSAGE
        drop.deleted.add(command.msg)
        return ok(`Message ${command.msg} deleted`)
      case 'NOOP':
        return ok('')
      case 'RSET':
        drop.deleted.clear()
        return ok(`Maildrop has ${drop.messages.length} messages (${octets(drop.messages)} octets)`)
      default:
        return this.#badCommand(`${command.name} is not valid after authentication`)
    }
  }

  async #retrieve(drop: Maildrop, msg: number, top: number | undefined): Promise<Answer> {
    const m = this.#message(drop, msg)
    if (!m) return NO_SUCH_MESSAGE
    // a message is only in the snapshot when the maildrop has an INBOX
    const store = drop.store
    const inbox = drop.inbox as MailboxId
    const signal = this.#conn.signal
    const uids = uidSet([m.uid])
    let present = false
    let index: MessageMeta['index']
    for await (const page of store.fetchMeta(inbox, uids, this.#utf8 ? ['size'] : ['size', 'index'], {}, signal)) {
      present ||= page.length > 0
      index = page[0]?.index
    }
    if (!present) {
      this.#conn.log.info(`message ${msg} (uid ${m.uid}) was expunged by another session`)
      return err(`Message ${msg} was removed by another session`)
    }
    if (top === undefined && this.#opts.config.main.retr_sets_seen)
      await store.store(inbox, uids, { op: 'add', flags: ['\\Seen'] }, null, this.#origin, signal)
    const open = (start: number, end: number) => store.openPart({ blob: m.blob, start, end }, signal)
    const whole = { start: 0, end: m.size }
    const replacements = index ? await surrogateReplacements(index.root, whole, open) : []
    const size = surrogateSize(whole, replacements)
    const source = replacements.length ? surrogateSlice(open, whole, replacements, 0, size) : await open(0, m.size)
    const reply: Pop3Reply = { ok: true, text: top === undefined ? `${size} octets` : 'Top of message follows' }
    return top === undefined ? { type: 'message', reply, source } : { type: 'message', reply, source, topLines: top }
  }

  get #origin(): ChangeOrigin {
    return { protocol: 'pop3', session: this.#conn.id }
  }

  /** RFC 1939 §6 UPDATE: `\Deleted` on this session's deletions, then expunge exactly those UIDs. */
  async #quit(): Promise<Answer> {
    const drop = this.#maildrop
    if (this.#state === 'authorization' || !drop) return closeWith({ ok: true, text: 'Bye' })
    this.#state = 'update'
    const uids = uidSet([...drop.deleted].map((n) => (drop.messages[n - 1] as MaildropMessage).uid))
    const left = drop.messages.length - drop.deleted.size
    if (drop.deleted.size === 0) return closeWith({ ok: true, text: `Signing off (${left} messages left)` })
    const store = drop.store
    const inbox = drop.inbox as MailboxId
    try {
      await store.store(inbox, uids, { op: 'add', flags: ['\\Deleted'] }, null, this.#origin, this.#conn.signal)
      const { expunged } = await store.expunge(inbox, uids, this.#origin, this.#conn.signal)
      this.#conn.log.info(`UPDATE: expunged ${expunged.ranges.length ? uidsLabel(expunged.ranges) : 'nothing'}`)
    } catch (error) {
      this.#conn.log.error('UPDATE failed', error instanceof Error ? error : new Error(String(error)))
      return closeWith({ ok: false, code: 'SYS/TEMP', text: 'Some deleted messages were not removed' })
    }
    return closeWith({ ok: true, text: `Signing off (${left} messages left)` })
  }
}

const uidsLabel = (ranges: readonly (readonly [number, number])[]) =>
  ranges.map(([a, b]) => (a === b ? `${a}` : `${a}:${b}`)).join(',')

/** Snapshots INBOX: UIDs, sizes and blobs at this moment. A missing account is created; a missing INBOX is empty. */
async function openMaildrop(service: StoreService, account: AccountId, signal?: AbortSignal): Promise<Maildrop> {
  const empty = (store: AccountStore): Maildrop => ({
    account,
    store,
    inbox: null,
    uidValidity: 0,
    messages: [],
    deleted: new Set(),
  })
  const store = await service.open(account, signal).catch(async (error: unknown) => {
    if (!(error instanceof StoreError && error.code === 'STORE_NO_MAILBOX')) throw error
    await service.ensureAccount(account, signal)
    return service.open(account, signal)
  })
  try {
    const inbox = (await store.mailboxes(signal)).find((m) => m.name.toUpperCase() === 'INBOX')
    if (!inbox) return empty(store)
    const selected = await store.select(inbox.id, {}, signal)
    const messages: MaildropMessage[] = []
    if (selected.uids.length) {
      const pages = store.fetchMeta(inbox.id, uidSet(selected.uids), ['size', 'blob'], {}, signal)
      for await (const page of pages)
        for (const m of page) messages.push({ uid: m.uid, size: m.size as number, blob: m.blob as BlobId })
    }
    messages.sort((a, b) => a.uid - b.uid)
    return { account, store, inbox: inbox.id, uidValidity: selected.info.uidValidity, messages, deleted: new Set() }
  } catch (error) {
    await store.close()
    throw error
  }
}
