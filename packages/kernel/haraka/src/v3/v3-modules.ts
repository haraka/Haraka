import { createRequire } from 'node:module'
import util from 'node:util'

import config, { Config } from '@haraka/config'
import * as constants from '@haraka/constants'
import DSN from '@haraka/dsn'
import MessageStream from '@haraka/message-stream'
import * as netUtils from '@haraka/net-utils'
import Notes from '@haraka/notes'
import ResultStore from '@haraka/results'
import * as tld from '@haraka/tld'
import * as utils from '@haraka/utils'

import { logger } from './logger.ts'

type Callback<T> = (err: Error | null, value: T) => void
type DirOptions = Parameters<Config['getDir']>[1]
type PipeOptions = Parameters<MessageStream['get_data']>[0]

/** v3 (haraka-config 1.x) `getDir(name, opts, done)`; 2.x is promise-only and throws on a callback. */
const getDir = Config.prototype.getDir
Config.prototype.getDir = function (
  this: Config,
  name: string,
  opts?: DirOptions | Callback<unknown>,
  done?: Callback<unknown>,
) {
  const cb = typeof opts === 'function' ? opts : done
  const files = getDir.call(this, name, typeof opts === 'function' ? undefined : opts)
  if (cb === undefined) return files
  files.then(
    (f) => cb(null, f),
    (err: Error) => cb(err, undefined),
  )
  return files
}

/** v3 (haraka-message-stream 2.x) callbacks on `add_line_end` and `get_data`; 3.x returns promises only. */
class LegacyMessageStream extends MessageStream {
  override add_line_end(cb?: () => void): Promise<void> {
    const written = super.add_line_end()
    if (cb) written.then(cb, () => {})
    return written
  }

  override get_data(options?: PipeOptions | ((data: Buffer) => void), cb?: (data: Buffer) => void): Promise<Buffer> {
    const done = typeof options === 'function' ? options : cb
    const data = super.get_data(typeof options === 'function' ? undefined : options)
    if (done) data.then(done, () => {})
    return data
  }
}

/** v3 (haraka-utils 2.x) `close(cb)`; 3.x is promise-only. */
class LegacyFsyncWriteStream extends utils.FsyncWriteStream {
  override close(cb?: (err?: Error | null) => void): Promise<void> {
    const closed = super.close()
    if (cb) closed.then(() => cb(), cb)
    return closed
  }
}

const withCallback = <T>(p: Promise<T>, cb: Callback<T> | undefined, failed: T): Promise<T> => {
  if (cb)
    p.then(
      (v) => cb(null, v),
      (err: Error) => cb(err, failed),
    )
  return p
}

/**
 * haraka-net-utils 1.x: `get_mx`, `get_ips_by_host` and `get_public_ip` take callbacks, and `config` is assignable
 * (2.x has `set_config`). A plain object: a test or plugin may also replace a function on it, as on v3's exports.
 */
const legacyNetUtils: Record<string, unknown> = {
  ...netUtils,
  get_mx: (domain: string, cb?: Callback<netUtils.HarakaMx[]>) => withCallback(netUtils.get_mx(domain), cb, []),
  get_public_ip: (cb?: Callback<string | null>) => withCallback(netUtils.get_public_ip(), cb, null),
  async get_ips_by_host(hostname: string, done?: (errors: unknown[], ips: string[]) => void) {
    const { addrs, errors } = await netUtils.getHostIPs(hostname)
    const ips = [...new Set(addrs)]
    done?.(errors, ips)
    return ips
  },
}
Object.defineProperty(legacyNetUtils, 'config', {
  get: () => netUtils.config,
  set: (cfg: Config) => netUtils.set_config(cfg),
  enumerable: true,
})

const here = createRequire(import.meta.url)

/**
 * Loads a library whose fallback logger is `console.log`, which it keeps from its load on: @haraka/email-message
 * notes a missing native iconv with it. Its notices go to the log at debug, stdout stays the operator's.
 */
function quietly(origin: string, load: () => unknown): unknown {
  const { log } = console
  const debug = logger.log_if_level('DEBUG', 'LOGDEBUG', origin)
  console.log = (...args: unknown[]) => void debug(util.format(...args))
  try {
    return load()
  } finally {
    console.log = log
  }
}

const modules: Record<string, () => unknown> = {
  'haraka-config': () => config,
  'haraka-constants': () => constants,
  'haraka-dsn': () => DSN,
  'haraka-email-message': () => ({
    ...(quietly('email-message', () => here('@haraka/email-message')) as typeof import('@haraka/email-message')),
    stream: LegacyMessageStream,
  }),
  'haraka-message-stream': () => LegacyMessageStream,
  'haraka-net-utils': () => legacyNetUtils,
  'haraka-notes': () => Notes,
  'haraka-results': () => ResultStore,
  'haraka-tld': () => tld,
  'haraka-utils': () => ({ ...utils, FsyncWriteStream: LegacyFsyncWriteStream }),
}
const loaded = new Map<string, unknown>()

/**
 * A v3 core library a plain v3 plugin requires by its v3 name (Haraka's node_modules held them): the 2.x `@haraka/*`
 * module, with v3's signatures where 2.x changed them. One object per name, as one `require` cache gave v3. Undefined
 * for any other name.
 */
export function v3Module(name: string): unknown {
  const load = Object.hasOwn(modules, name) ? modules[name] : undefined
  if (load === undefined) return undefined
  if (!loaded.has(name)) loaded.set(name, load())
  return loaded.get(name)
}
