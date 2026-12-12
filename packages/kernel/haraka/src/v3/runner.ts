// biome-ignore-all lint/correctness/noVoidTypeReturn: a faithful port of plugins.js, whose callbacks end with `return next()`
import { type Decision, DEFAULT_ON_ERROR, type OnError, type PluginName } from '#core'
import type { LegacyVerdict, ReplyTable, RespondHook } from '@haraka/smtp'
import * as constants from '@haraka/constants'

/** haraka-constants numeric values (`cont` = 900, `ok` = 906, ...). Kept numeric: v3 plugins compare them with `===`. */
export type RetvalNumber = number

/** v3 `next(retval, msg)`: msg is a string, a multi-line array, or a haraka-dsn DSN object. */
export type LegacyNext = (retval?: RetvalNumber, msg?: unknown) => void

export interface LegacyPluginInstance {
  readonly name: string
  /** Seconds; v3 meaning and log text (`plugin timeout`). 0 = none. */
  timeout: number
  readonly [method: string]: unknown
}

export interface ChainItem {
  readonly plugin: LegacyPluginInstance
  readonly method: string
  readonly priority: number
}

/** The object a chain runs on: a Connection, an HMailItem, the server or the logger (01 §10 C2). */
export interface LegacyHookTarget {
  readonly constructor: { readonly name: string }
  logdebug(...args: unknown[]): unknown
  loginfo(...args: unknown[]): unknown
  logerror(...args: unknown[]): unknown
  logcrit(...args: unknown[]): unknown
  state?: number
  transaction?: { readonly notes: { skip_plugins?: string[] } } | null
}

export interface LegacyResult {
  /** The hook whose `<hook>_respond` applies; differs from the started hook after HOOK_NEXT. */
  readonly hook: string
  readonly retval: RetvalNumber
  readonly msg: unknown
  /** The plugin whose verdict ended the chain; null when every hook continued. */
  readonly plugin: PluginName | null
  readonly method: string | null
  /** Set when the verdict came from a crash or a timeout, for decidedBy. */
  readonly failure?: 'throw' | 'reject' | 'timeout'
}

export interface LegacyRunnerOptions {
  /** Per plugin (00 §9.1): `tempfail` default, `continue` restores v3's CONT on a sync throw or rejection. */
  readonly onError: (plugin: string) => OnError
  readonly wouldLog: (level: number) => boolean
}

/**
 * A port of v3 plugins.js run_hooks / run_next_hook (00 §5.1, trial build `legacy/src/runner.ts`): ordered chains,
 * the `deny` detour, HOOK_NEXT, `skip_plugins`, a second `next()` ignored, late callbacks dropped after disconnect,
 * one timer per chain armed only when a hook goes async. Legacy chains are serial per connection.
 *
 * `run` is sync-aware: it returns the result directly when every hook called next() before returning, and a promise
 * only otherwise (05 §4.1).
 */
export interface LegacyHookRunner {
  register(hook: string, plugin: LegacyPluginInstance, method: string, priority?: unknown): void
  chain(hook: string): readonly ChainItem[]
  /** Null: the chain was dropped (client disconnected, or a required hook cancelled it). */
  run(hook: string, target: LegacyHookTarget, params?: unknown): LegacyResult | null | Promise<LegacyResult | null>
}

/** The one translation point from `{retval, msg}` to a v4 decision (02 §4.4), through the reply table. */
export interface LegacyDecisionMapper {
  readonly table: ReplyTable
  toDecision(hook: RespondHook, result: LegacyResult, context: { readonly rcpt?: string }): Decision | undefined
  verdictName(retval: RetvalNumber): LegacyVerdict | 'STOP' | 'UNKNOWN'
}

const { cont, ok, denysoft, deny, denydisconnect, denysoftdisconnect, next_hook } = constants
const DISCONNECTING = constants.connection.state.DISCONNECTING as number
const LOGINFO = 6
const LOGDEBUG = 7

type Failure = LegacyResult['failure']
type HookCallback = (retval?: number, msg?: unknown) => void

/** The remaining part of one chain: v3's `hooks_to_run`, as a cursor instead of a shifted copy. */
interface PendingHooks {
  items: readonly ChainItem[]
  pos: number
  /** One timer per chain, armed when a hook first returns without calling next(), refreshed for later async hooks. */
  timer?: ReturnType<typeof setTimeout> | undefined
  timerMs?: number
  /** The callback of the hook the timer is guarding. */
  active?: HookCallback | null
}

/** The chain state v3 keeps on the target itself (plugins.js). */
interface Target extends LegacyHookTarget {
  hooks_to_run?: PendingHooks | null
  saved_hooks_to_run?: PendingHooks | null
  current_hook?: HookCallback | null
  hook?: string | null
  deny_respond?: HookCallback
}

/** Called once per chain with the verdict, or with null when the chain was dropped (cancelled or disconnected). */
type Respond = (result: LegacyResult | null) => void

function result(
  hook: string,
  retval: number,
  msg: unknown,
  item: ChainItem | undefined,
  failure: Failure,
): LegacyResult {
  const r = {
    hook,
    retval,
    msg,
    plugin: item === undefined ? null : (item.plugin.name as PluginName),
    method: item?.method ?? null,
  }
  return failure === undefined ? r : { ...r, failure }
}

/** Passed to a running hook's callback by a required hook that pre-empts its chain (v3's `current_hook[2]()`). */
const CANCEL = Symbol('cancel') as unknown as number
const TIMEOUT = Symbol('timeout') as unknown as number

function onTimeout(pending: PendingHooks): void {
  pending.active?.(TIMEOUT)
}

function stopTimer(pending: PendingHooks) {
  if (pending.timer === undefined) return
  clearTimeout(pending.timer)
  pending.timer = undefined
}

const NO_HOOKS: PendingHooks = Object.freeze({ items: [], pos: 0 }) as PendingHooks

const isRequiredHook = (hook: string) => hook === 'reset_transaction' || hook === 'disconnect' || hook === 'log'

const isDenyRetval = (val: number) =>
  val === deny || val === denysoft || val === denydisconnect || val === denysoftdisconnect

/** Client lines during an AUTH exchange carry credentials (v3 #3657); marked at dispatch before auth clears the flag. */
const authLines = new WeakSet<object>()

// plugins.js identifies a connection by constructor name (01 §10 C2), so the compat class must be named Connection.
function clientDisconnected(target: Target): boolean {
  // State first: it is a cheap read, and the name check only matters once a client is disconnecting.
  if ((target.state as number) >= DISCONNECTING && target.constructor.name === 'Connection') {
    target.logdebug('client has disconnected')
    return true
  }
  return false
}

function sanitize(target: Target, msg: unknown): unknown {
  if (!msg) return ''
  if (typeof msg === 'string') return msg
  if (typeof msg === 'object') {
    if (msg.constructor.name === 'DSN') return (msg as { reply: unknown }).reply
    const sanitized: Record<string, unknown> = { ...msg }
    delete sanitized.password
    delete sanitized.auth_pass
    return JSON.stringify(sanitized)
  }
  target.logerror(`what is ${msg} (typeof ${typeof msg})?`)
}

/** A register_hook priority as v3 reads it: -100 (first) to 100, anything else 0. */
export function v3Priority(priority: unknown): number {
  // biome-ignore lint/correctness/useParseIntRadix: v3 parses without a radix, so `0x10` is 16
  const prio = parseInt(priority as string) || 0
  return Math.min(100, Math.max(-100, prio))
}

/**
 * A port of plugins.js run_hooks / run_next_hook (v3.4.2, lines 394-605). Same algorithm and log text; three changes:
 * the chain is a cursor, the timeout timer is armed only when a hook returns without calling next(), and a
 * thenable returned by a hook has its rejection handled by the error policy.
 */
export class HookRunner implements LegacyHookRunner {
  readonly chains = new Map<string, ChainItem[]>()
  readonly onError: (plugin: string) => OnError
  readonly wouldLog: (level: number) => boolean

  constructor({ onError = () => DEFAULT_ON_ERROR, wouldLog = () => false }: Partial<LegacyRunnerOptions> = {}) {
    this.onError = onError
    this.wouldLog = wouldLog
  }

  /** on_error (00 §9.1): `tempfail` turns a crash into DENYSOFT; `continue` restores v3's CONT. `log` is an observe hook. */
  crashRetval(plugin: string, hook: string): RetvalNumber {
    return hook === 'log' || this.onError(plugin) === 'continue' ? cont : denysoft
  }

  chain(hook: string): readonly ChainItem[] {
    return this.chains.get(hook) ?? []
  }

  /** plugins.js register_hook + the priority sort in load_plugins; Array#sort is stable, which keeps v3's `order` tiebreak. */
  register(hook: string, plugin: LegacyPluginInstance, method: string, priority?: unknown): void {
    const chain = this.chains.get(hook) ?? []
    chain.push({ plugin: plugin as LegacyPluginInstance, method, priority: v3Priority(priority) })
    chain.sort((a, b) => a.priority - b.priority)
    this.chains.set(hook, chain)
  }

  /** Sync-aware entry point: returns the verdict directly when every hook called next() before returning. */
  run(hook: string, target: LegacyHookTarget, params?: unknown): LegacyResult | null | Promise<LegacyResult | null> {
    let sync = true
    let syncResult: LegacyResult | null | undefined
    let resolve: Respond | undefined
    this.runHooks(hook, target, params, (result) => {
      if (sync) {
        syncResult = result
        return
      }
      const r = resolve as Respond
      resolve = undefined
      r(result)
    })
    sync = false
    if (syncResult !== undefined) return syncResult
    return new Promise<LegacyResult | null>((r) => {
      resolve = r
    })
  }

  runHooks(hook: string, target: Target, params: unknown, respond: Respond): void {
    const required = isRequiredHook(hook)
    if (clientDisconnected(target) && !required) {
      target.logdebug(`aborting ${hook} hook`)
      return respond(null)
    }

    if (hook !== 'log' && this.wouldLog(LOGDEBUG)) target.logdebug(`running ${hook} hooks`)

    if (required && target.current_hook) target.current_hook(CANCEL)

    if (
      !required &&
      hook !== 'deny' &&
      target.hooks_to_run &&
      target.hooks_to_run.pos < target.hooks_to_run.items.length
    ) {
      throw new Error('We are already running hooks! Fatal error!')
    }

    if (
      hook === 'unrecognized_command' &&
      (target as { notes?: { authenticating?: unknown } }).notes?.authenticating &&
      Array.isArray(params)
    ) {
      authLines.add(params)
    }
    if (hook === 'deny') target.saved_hooks_to_run = target.hooks_to_run
    target.hooks_to_run = { items: this.chains.get(hook) ?? [], pos: 0 }
    this.runNextHook(hook, target, params, respond)
  }

  runNextHook(hook: string, target: Target, params: unknown, respond: Respond): void {
    const required = isRequiredHook(hook)
    // Called for its debug line only: every caller has already stopped a non-required chain on a disconnected client.
    clientDisconnected(target)
    const pending = target.hooks_to_run as PendingHooks
    const debug = hook !== 'log' && this.wouldLog(LOGDEBUG)
    let calledOnce = false
    let dropped = false
    let timedOut = false
    let cancelled = false
    let item: ChainItem | undefined

    // One closure per hook call: it is next(), and with the CANCEL sentinel also the cancel function v3 kept beside it.
    let failure: Failure
    // Set before the runner calls next() for a crash; a plugin's own extra next() arguments never reach it.
    let crashed: Failure
    const callback = (retval?: number, msg?: unknown): void => {
      if (pending.active === callback) pending.active = null
      target.current_hook = null
      // current_hook is cleared on the first callback, so a cancel always arrives before any verdict.
      if (retval === CANCEL) {
        cancelled = true
        dropped = true
        stopTimer(pending)
        return respond(null)
      }
      if (cancelled) return
      if (retval === TIMEOUT) {
        timedOut = true
        crashed = 'timeout'
        target.logcrit(
          `Plugin ${(item as ChainItem).plugin.name} timed out on hook ${hook} - make sure it calls the callback`,
        )
        retval = denysoft
        msg = 'plugin timeout'
      }

      if (clientDisconnected(target) && !required) {
        target.logdebug(`ignoring ${(item as ChainItem).plugin.name} plugin callback`)
        if (calledOnce || dropped) return
        dropped = true
        stopTimer(pending)
        return respond(null)
      }
      if (calledOnce && hook !== 'log') {
        if (!timedOut) {
          target.logerror(
            `${(item as ChainItem).plugin.name} plugin ran callback multiple times - ignoring subsequent calls`,
            new Error(),
          )
        }
        return
      }
      calledOnce = true
      failure = crashed
      if (!retval) retval = cont

      this.logRunItem(item, hook, retval, target, params, msg)

      const t = target.hooks_to_run as PendingHooks
      if (t.pos < t.items.length && (retval === cont || hook === 'connect_init' || hook === 'disconnect')) {
        return this.runNextHook(hook, target, params, respond)
      }

      stopTimer(pending)
      if (item && isDenyRetval(retval) && !hook.startsWith('init_')) {
        const denyfn = this.getDenyFn(target, hook, params, retval, msg, respond, item, failure)
        target.deny_respond = denyfn
        return this.runHooks('deny', target, [retval, msg, item.plugin.name, item.method, params, hook], (r) => {
          if (r === null) return respond(null)
          denyfn(r.retval, r.msg)
        })
      }
      target.hooks_to_run = NO_HOOKS
      if (hook === 'unrecognized_command' && retval === next_hook) {
        return this.runHooks(msg as string, target, undefined, respond)
      }
      respond(result(hook, retval, msg, item, failure))
    }

    if (pending.pos >= pending.items.length) return callback()

    item = pending.items[pending.pos++] as ChainItem
    const { plugin, method } = item

    // v3 builds this string on every hook call; it is only built here when debug lines are kept.
    if (debug) target.logdebug(`running ${hook} hook in ${plugin.name} plugin`)

    if (target.transaction?.notes.skip_plugins?.includes(plugin.name)) {
      target.logdebug(`skipping ${plugin.name}_${hook} by request in notes`)
      return callback()
    }

    let returned: unknown
    try {
      target.current_hook = callback
      target.hook = hook
      returned = (plugin[method] as (...a: unknown[]) => unknown).call(plugin, callback, target, params)
    } catch (err) {
      if (hook !== 'log') target.logcrit(`Plugin ${plugin.name} failed:`, err)
      crashed = 'throw'
      return callback(this.crashRetval(plugin.name, hook))
    }

    if (typeof (returned as PromiseLike<unknown> | undefined)?.then === 'function') {
      ;(returned as PromiseLike<unknown>).then(undefined, (err: unknown) => {
        if (hook !== 'log') target.logcrit(`Plugin ${plugin.name} failed:`, err)
        if (calledOnce || cancelled || dropped) return
        crashed = 'reject'
        callback(this.crashRetval(plugin.name, hook))
      })
    }

    if (calledOnce || cancelled || dropped) return

    if (hook !== 'log' && plugin.timeout) {
      const ms = plugin.timeout * 1000
      pending.active = callback
      if (pending.timer !== undefined && pending.timerMs === ms) {
        pending.timer.refresh()
      } else {
        stopTimer(pending)
        pending.timerMs = ms
        pending.timer = setTimeout(onTimeout, ms, pending)
      }
    }
  }

  logRunItem(
    item: ChainItem | undefined,
    hook: string,
    retval: number,
    target: Target,
    params: unknown,
    msg: unknown,
  ): void {
    if (!item || hook === 'log') return
    const isNotCont = retval !== cont && this.wouldLog(LOGINFO)
    if (!isNotCont && !this.wouldLog(LOGDEBUG)) return
    const log = isNotCont ? target.loginfo : target.logdebug
    log.call(target, {
      hook,
      plugin: item.plugin.name,
      function: item.method,
      params:
        !params || (typeof params === 'object' && authLines.has(params))
          ? ''
          : typeof params === 'string'
            ? params
            : (params as unknown[])[0],
      retval: constants.translate(retval),
      msg: sanitize(target, msg),
    })
  }

  getDenyFn(
    target: Target,
    hook: string,
    params: unknown,
    retval: number,
    msg: unknown,
    respond: Respond,
    item: ChainItem,
    failure: Failure,
  ) {
    return (denyRetval?: number, denyMsg?: unknown) => {
      if (denyRetval === ok) {
        // ': deny_msg' is a literal in v3 (plugins.js:591); kept so log parsers match.
        target.loginfo(`deny(soft?) overridden by deny hook${denyMsg ? ': deny_msg' : ''}`)
        const saved = target.saved_hooks_to_run as PendingHooks
        if (saved.pos < saved.items.length) {
          target.hooks_to_run = saved
          return this.runNextHook(hook, target, params, respond)
        }
        target.hooks_to_run = NO_HOOKS
        return respond(result(hook, cont, denyMsg, undefined, undefined))
      }
      target.saved_hooks_to_run = NO_HOOKS
      target.hooks_to_run = NO_HOOKS
      respond(result(hook, retval, msg, item, failure))
    }
  }
}
