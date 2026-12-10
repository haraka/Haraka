// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import path from 'node:path'

import { Address } from '@haraka/email-address'

import { createConnection } from '@haraka/legacy'
import { Plugin } from '@haraka/legacy'
import { invoke } from './invoke.ts'
import { stub } from './stub.ts'

const LOG_METHODS = [
  'logdebug',
  'logprotocol',
  'loginfo',
  'lognotice',
  'logwarn',
  'logerror',
  'logcrit',
  'logalert',
  'logemerg',
  'logdata',
]

export function toAddress(v: unknown) {
  if (v instanceof Address) return v
  if (typeof v === 'string') return new Address(v.startsWith('<') ? v : `<${v}>`)
  if (v && typeof v === 'object' && 'address' in v && v.address) return new Address(`<${v.address}>`)
  return v
}

export const callHook = (plugin: Record<string, any>, method: string, connection: unknown, ...args: unknown[]) =>
  invoke(plugin, method, [connection, ...args])

export function makePlugin(
  name: string,
  { register = true, configDir }: { register?: boolean; configDir?: string } = {},
) {
  const plugin = new Plugin(name)
  if (configDir) plugin.config = plugin.config.module_config(path.resolve(configDir))
  if (register) plugin.register()
  return plugin
}

export interface MakeConnectionOpts {
  ip?: string
  withTxn?: boolean
  relaying?: boolean
  helo?: string
  host?: string
  mailFrom?: unknown
  rcptTo?: unknown[]
  notes?: object
  txNotes?: object
  server?: Record<string, unknown>
  silent?: boolean
  stubLogs?: boolean
}

export function makeConnection({
  ip = '127.0.0.1',
  withTxn = false,
  relaying = false,
  helo,
  host,
  mailFrom,
  rcptTo,
  notes,
  txNotes,
  server,
  silent = false,
  stubLogs = false,
}: MakeConnectionOpts = {}) {
  const conn = createConnection({}, server ?? {})
  conn.remote.ip = ip
  if (host) conn.remote.host = host
  if (helo) {
    conn.hello.host = helo
    conn.hello.verb = 'EHLO'
  }
  if (silent || stubLogs) {
    for (const m of LOG_METHODS) conn[m] = silent ? () => {} : stub()
  }
  if (notes) Object.assign(conn.notes, notes)
  if (withTxn || mailFrom || rcptTo || txNotes) conn.init_transaction()
  if (mailFrom) conn.transaction.mail_from = toAddress(mailFrom)
  if (rcptTo) conn.transaction.rcpt_to = rcptTo.map(toAddress)
  if (txNotes) Object.assign(conn.transaction.notes, txNotes)
  if (relaying) conn.relaying = true
  return conn
}

export function getResult(
  connection: { results: { get(n: string): unknown } },
  pluginOrName: string | { name: string },
) {
  const name = typeof pluginOrName === 'string' ? pluginOrName : pluginOrName.name
  return connection.results.get(name) ?? { pass: [], fail: [], skip: [], err: [], data: {} }
}
