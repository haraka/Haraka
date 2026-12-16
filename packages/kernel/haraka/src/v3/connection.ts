// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import path from 'node:path'

import { unmapIpv4 } from '#core/public-net'
import ResultStore from '@haraka/results'
import * as constants from '@haraka/constants'
import * as utils from '@haraka/utils'
import { isHostOrAddress } from '@haraka/smtp'

import { addLogMethods } from './logger.ts'
import { newSession, stateAccessors, type SessionState } from './state.ts'
import { Transaction } from './transaction.ts'
import { v3Module } from './v3-modules.ts'

const states = constants.connection.state

/** A verdict by code (DENY) or by name ('deny'), as @haraka/test-fixtures 2 takes it. */
const verdict = (retval: unknown): unknown =>
  typeof retval === 'string' ? (constants as Record<string, unknown>)[retval.toLowerCase()] : retval

interface Refusal {
  readonly temp: boolean
  readonly disconnect: boolean
}

/** How a *_respond refuses a DENY-family verdict; null for every other verdict. */
function refusal(retval: unknown): Refusal | null {
  switch (verdict(retval)) {
    case constants.deny:
      return { temp: false, disconnect: false }
    case constants.denydisconnect:
      return { temp: false, disconnect: true }
    case constants.denysoft:
      return { temp: true, disconnect: false }
    case constants.denysoftdisconnect:
      return { temp: true, disconnect: true }
  }
  return null
}

type Client = Record<string, any>
type Server = Record<string, any>
type Cfg = Record<string, any>

/**
 * The legacy connection: a view over SessionState with prototype accessors, no Proxy (05 §4.3).
 * Named Connection because plugins.js and logger.js find it by constructor name (02 §4.7).
 */
// biome-ignore lint/suspicious/noUnsafeDeclarationMerging: the interface below declares the log methods addLogMethods puts on the prototype
export class Connection {
  readonly session: SessionState
  /** A plain own property, not an accessor: test suites `delete connection.transaction`, which an accessor ignores. */
  transaction: any = null
  client: Client
  server: Server
  cfg: Cfg
  current_data: Buffer | null = null
  encoding = 'utf8'
  prev_state: number | null = null
  loop_code: unknown = null
  loop_msg: unknown = null
  ehlo_hello_message = 'Haraka Test is at your service.'
  connection_close_message = 'closing test connection.'
  banner_includes_uuid = true
  deny_includes_uuid = true
  hooks_to_run: unknown = null
  last_reject = ''
  max_bytes = 0
  max_mime_parts = 1000
  totalbytes = 0
  max_line_length = 512
  max_data_line_length = 992
  last_rcpt_msg: unknown = null

  declare uuid: string
  declare remote: SessionState['remote']
  declare local: SessionState['local']
  declare hello: SessionState['hello']
  declare tls: SessionState['tls']
  declare proxy: SessionState['proxy']
  declare notes: any
  declare results: any
  declare state: number
  declare tran_count: number
  declare rcpt_count: SessionState['rcptCount']
  declare msg_count: SessionState['msgCount']
  declare capabilities: string[] | null
  declare esmtp: boolean
  declare pipelining: boolean
  declare early_talker: boolean
  declare errors: number
  declare last_response: string | null
  declare current_line: string | null
  declare hook: string | null
  declare start_time: number
  declare _relaying: boolean

  /** `session`: a view over a session its owner already set up (v4's compat Connection), which is used as it is. */
  constructor(client: Client, server: Server, cfg: Cfg, session?: SessionState) {
    this.session = session ?? newSession(utils.uuid(), states.PAUSE)
    this.client = client
    this.server = server
    this.cfg = cfg
    if (session) return
    this.set('tls', 'enabled', !!server.has_tls)
    this.results = new ResultStore(this)
    if (this.cfg.headers.show_version)
      this.local.info += `/${utils.getVersion(path.join(import.meta.dirname, '..', '..'))}`
    Connection.setupClient(this)
  }

  get relaying() {
    const txn = this.transaction
    if (txn instanceof Transaction) return txn.state.relaying ?? this.session.relaying
    if (txn && '_relaying' in txn) return txn._relaying
    return this.session.relaying
  }

  set relaying(val: boolean) {
    const txn = this.transaction
    if (txn instanceof Transaction) txn.state.relaying = val
    else if (txn) txn._relaying = val
    else this.session.relaying = val
  }

  static setupClient(self: Connection) {
    const client = self.client
    if (Object.keys(client).length === 0) return
    const ip = client.remoteAddress
    if (!ip) {
      self.logdebug('setupClient got no IP address for this connection!')
      client.destroy()
      return
    }
    const localAddr = (typeof self.server.address === 'function' && self.server.address()) || {
      address: '127.0.0.1',
      port: 25,
    }
    self.local.ip = unmapIpv4(client.localAddress || localAddr.address)
    self.local.port = client.localPort || localAddr.port
    self.results.add({ name: 'local' }, self.local)
    self.remote.ip = unmapIpv4(ip)
    self.remote.port = client.remotePort
    self.results.add({ name: 'remote' }, self.remote)
    self.lognotice('connect', {
      ip: self.remote.ip,
      port: self.remote.port,
      local_ip: self.local.ip,
      local_port: self.local.port,
    })

    if (!client.on) return
    const logData: Record<string, unknown> = { ip: self.remote.ip }
    if (self.remote.host) logData.host = self.remote.host

    const fail = (msg: string) => {
      if (self.state >= states.DISCONNECTING) return
      self.loginfo(msg, logData)
      self.fail()
    }
    client.on('end', () => {
      if (self.state < states.DISCONNECTING) self.remote.closed = true
      fail('client half closed connection')
    })
    client.on('close', () => {
      if (self.state < states.DISCONNECTING) self.remote.closed = true
      fail('client dropped connection')
    })
    client.on('error', (err: Error) => fail(`client connection error: ${err}`))
    client.on('timeout', () => {
      if (self.state >= states.DISCONNECTED) {
        client.destroy()
        self.loginfo(`timeout, destroy socket (state:${self.state})`)
        return
      }
      if (self.state >= states.DISCONNECTING) return
      self.respond(421, 'timeout', () => self.fail('client connection timed out', logData))
    })
    client.on('data', (data: Buffer) => self.process_data(data))
  }

  fail(err?: string, errData?: unknown) {
    if (err) this.logwarn(err, errData)
    this.hooks_to_run = []
    this.disconnect()
  }

  setTLS(obj: Record<string, unknown>) {
    this.set('hello', 'host', undefined)
    this.set('tls', 'enabled', true)
    for (const t of ['cipher', 'verified', 'verifyError', 'peerCertificate']) {
      if (obj[t] !== undefined) this.set('tls', t, obj[t])
    }
  }

  set(...args: unknown[]) {
    const [propStr, val] = args.length === 3 ? [`${args[0]}.${args[1]}`, args[2]] : [args[0] as string, args[1]]
    const parts = (propStr as string).split('.')
    let loc = this as unknown as Record<string, any>
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] as string
      if (part === '__proto__' || part === 'constructor' || part === 'prototype') continue
      if (i < parts.length - 1) {
        if (loc[part] === undefined) loc[part] = {}
        loc = loc[part]
        continue
      }
      loc[part] = val
    }
  }

  get(propStr: string) {
    return propStr.split('.').reduce((prev: any, curr) => (prev ? prev[curr] : undefined), this)
  }

  /**
   * RFC 8601 results for the Authentication-Results field (connection.js auth_results): `message` is stored on the
   * transaction (or the session before MAIL); the return is the assembled field value, empty when there are none.
   */
  auth_results(message?: string): string {
    // biome-ignore lint/suspicious/noControlCharactersInRegex: results text reaches a header (v3 GHSA fix)
    const clean = (v: string) => v.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    const holder = (this.transaction ?? this) as { notes: Record<string, string[] | undefined> }
    holder.notes.authentication_results ??= []
    if (message) holder.notes.authentication_results.push(clean(message))
    const session = (this.notes as Record<string, string[] | undefined>).authentication_results ?? []
    const txn = this.transaction === null ? [] : (holder.notes.authentication_results as string[])
    const all = [...session, ...txn]
    return all.length === 0 ? '' : [clean(this.local.host), ...all].join(';\r\n\t')
  }

  respond(_code: number, _msg: unknown, func?: () => void) {
    if (typeof func === 'function') return func()
  }

  /** Starts the transaction before it returns, so a test may use it without awaiting (@haraka/test-fixtures 3.1). */
  init_transaction(done?: () => void): Promise<void> {
    this.tran_count++
    const txn = new Transaction(`${this.uuid}.${this.tran_count}`, this.cfg as never)
    txn.results = new ResultStore(this)
    this.transaction = txn
    if (done) done()
    return Promise.resolve()
  }

  reset_transaction(done?: () => void) {
    if (this.transaction && this.transaction.resetting === false) this.transaction.resetting = true
    else this.transaction = null
    if (done) done()
  }

  pause() {
    if (this.state >= states.DISCONNECTING) return
    this.client?.pause?.()
    if (this.state !== states.PAUSE_DATA) this.prev_state = this.state
    this.state = states.PAUSE_DATA
  }

  resume() {
    if (this.state >= states.DISCONNECTING) return
    this.client?.resume?.()
    if (this.prev_state && this.state === states.PAUSE_DATA) this.state = this.prev_state
    this.prev_state = null
    setImmediate(() => this._process_data())
  }

  process_data(data: Buffer) {
    this.current_data = this.current_data?.length ? Buffer.concat([this.current_data, data]) : data
    this._process_data()
  }

  _process_data() {
    if (this.state >= states.DISCONNECTING || this.state === states.PAUSE_DATA || !this.current_data) return
    // split on the bytes: decoding the unterminated tail would corrupt a UTF-8 character split across chunks
    const data = this.current_data
    const end = data.lastIndexOf(0x0a)
    if (end < 0) return
    this.current_data = end === data.length - 1 ? null : data.subarray(end + 1)
    for (const line of data.subarray(0, end).toString().split('\n')) {
      if (line !== '') this.process_line(`${line}\n`)
    }
  }

  process_line(line: string) {
    if (this.state >= states.DISCONNECTING) return
    this.current_line = line
  }

  disconnect() {
    if (this.state >= states.DISCONNECTING) return
    this.state = states.DISCONNECTING
    this.transaction = null
    this.client?.destroy?.()
    this.loginfo('disconnect')
  }

  get_capabilities() {
    const capabilities = ['PIPELINING', '8BITMIME', `SIZE ${this.cfg?.main?.max_bytes || 0}`]
    if (this.cfg?.main?.smtputf8) capabilities.push('SMTPUTF8')
    return capabilities
  }

  // The *_respond methods are @haraka/test-fixtures 2's: v4 sessions never call them.
  mail_respond(retval: unknown, msg?: string) {
    if (!this.transaction) {
      this.logerror('mail_respond found no transaction!')
      return
    }
    const sender = this.transaction.mail_from.format()
    const store = (action: string) =>
      this.transaction.results?.add(
        { name: 'mail_from' },
        { action, address: sender.length > 2 ? sender.slice(1, -1) : sender },
      )
    const no = refusal(retval)
    if (!no) {
      store('accept')
      return this.respond(250, msg || `sender ${sender} OK`)
    }
    this.respond(no.temp ? 450 : 550, msg || `sender ${sender} denied`, () => {
      store(no.temp ? 'tempfail' : 'reject')
      if (no.disconnect) this.disconnect()
      else this.reset_transaction()
    })
  }

  rcpt_incr(rcpt: { format(): string }, action: 'accept' | 'tempfail' | 'reject', msg?: unknown) {
    this.transaction.rcpt_count[action]++
    this.rcpt_count[action]++
    const recipient: Record<string, unknown> = { address: rcpt.format().slice(1, -1), action }
    if (msg && action !== 'accept') recipient.msg = msg
    this.transaction.results?.push({ name: 'rcpt_to' }, { recipient })
  }

  #rcptRefused(no: Refusal, msg: unknown) {
    const rcpt = this.transaction.rcpt_to[this.transaction.rcpt_to.length - 1]
    this.respond(no.temp ? 450 : 550, msg || `recipient ${rcpt.format()} denied`, () => {
      this.rcpt_incr(rcpt, no.temp ? 'tempfail' : 'reject', msg)
      if (no.disconnect) this.disconnect()
      else this.transaction.rcpt_to.pop()
    })
  }

  rcpt_ok_respond(retval: unknown, msg?: unknown) {
    if (!this.transaction) {
      this.logerror('rcpt_ok_respond found no transaction')
      return
    }
    const m = msg || this.last_rcpt_msg
    const no = refusal(retval)
    if (no) return this.#rcptRefused(no, m)
    const rcpt = this.transaction.rcpt_to[this.transaction.rcpt_to.length - 1]
    this.respond(250, m || `recipient ${rcpt.format()} OK`, () => this.rcpt_incr(rcpt, 'accept', m))
  }

  rcpt_respond(retval: unknown, msg?: unknown) {
    if (!this.transaction) {
      this.logerror('rcpt_respond found no transaction')
      return
    }
    const code = verdict(retval)
    const no = refusal(code)
    if (no) return this.#rcptRefused(no, msg)
    if (code === constants.ok || (code === constants.cont && this.relaying)) {
      this.last_rcpt_msg = msg
      return
    }
    const rcpt = this.transaction.rcpt_to[this.transaction.rcpt_to.length - 1]
    const rejMsg = `I cannot deliver mail for ${rcpt.format()}`
    this.respond(550, rejMsg, () => {
      this.rcpt_incr(rcpt, 'reject', rejMsg)
      this.transaction.rcpt_to.pop()
    })
  }

  data_respond(retval: unknown, msg?: unknown) {
    const no = refusal(retval)
    if (no) {
      return this.respond(no.temp ? 451 : 554, msg || 'Message denied', () => {
        if (no.disconnect) this.disconnect()
        else this.reset_transaction()
      })
    }
    this.respond(354, 'go ahead, make my day', () => {
      this.state = states.DATA
      if (this.transaction) this.transaction.data_bytes = 0
    })
  }
}

stateAccessors(Connection, 'session', {
  uuid: 'uuid',
  remote: 'remote',
  local: 'local',
  hello: 'hello',
  tls: 'tls',
  proxy: 'proxy',
  notes: 'notes',
  results: 'results',
  state: 'phase',
  tran_count: 'tranCount',
  rcpt_count: 'rcptCount',
  msg_count: 'msgCount',
  capabilities: 'capabilities',
  esmtp: 'esmtp',
  pipelining: 'pipelining',
  early_talker: 'earlyTalker',
  errors: 'errors',
  last_response: 'lastResponse',
  current_line: 'currentLine',
  hook: 'hook',
  start_time: 'startTime',
  _relaying: 'relaying',
})
addLogMethods(Connection, 'connection')

export interface Connection {
  logdebug(...a: unknown[]): unknown
  loginfo(...a: unknown[]): unknown
  lognotice(...a: unknown[]): unknown
  logerror(...a: unknown[]): unknown
  [k: string]: any
}

/**
 * The haraka-config v3 plugins read through: always `@haraka/config` 2, also when the install has its own
 * haraka-config 1.x (that copy re-stats a missing file on every `get()`, which plugins call per message).
 */
export function projectConfig(): any {
  return v3Module('haraka-config')
}

/**
 * The install root: the project under test (haraka-test-fixtures derives it from its own install path; a symlinked v4
 * kit cannot), else `HARAKA`, which `haraka -c` sets as v3's bin/haraka did, else the working directory.
 */
export const projectRoot = (): string => process.env.HARAKA_TEST_ROOT ?? process.env.HARAKA ?? process.cwd()

export function createConnection(client: Client = {}, server: Server = {}, cfg: Cfg = {}) {
  const smtpCfg =
    cfg && Object.keys(cfg).length
      ? cfg
      : projectConfig().get('smtp.ini', {
          booleans: ['+main.smtputf8', '+headers.add_received', '+headers.clean_auth_results'],
        })
  return new Connection(client, server, smtpCfg)
}

/** v3's connection.js exports, which a v3 bundled plugin imports (xclient: `is_hostname_or_ip`). */
export default {
  Connection,
  createConnection,
  is_hostname_or_ip: (host: unknown) => typeof host === 'string' && isHostOrAddress(host),
}
