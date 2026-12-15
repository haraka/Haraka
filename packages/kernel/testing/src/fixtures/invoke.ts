// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import type { OnError } from 'haraka/core'
import { HookRunner } from 'haraka/v3'

export interface HookResult {
  rc: unknown
  msg: unknown
}

export function normalize(value: unknown): HookResult {
  if (value === undefined || value === null) return { rc: undefined, msg: undefined }
  if (Array.isArray(value)) return { rc: value[0], msg: value[1] }
  if (typeof value === 'object' && 'rc' in value)
    return { rc: (value as HookResult).rc, msg: (value as HookResult).msg }
  return { rc: value, msg: undefined }
}

/**
 * `runner` mode (`HARAKA_TEST_KIT=runner`): a 3.x hook runs as a one-plugin chain through the real `HookRunner`, so a
 * throw or rejection follows on_error (`HARAKA_TEST_ON_ERROR`, default `tempfail`) as it would in a server, and a
 * missing verdict is CONT. `direct` (the default) keeps the haraka-test-fixtures 1.7.2 contract.
 */
const kitMode = (): 'runner' | 'direct' => (process.env.HARAKA_TEST_KIT === 'runner' ? 'runner' : 'direct')
const kitOnError = (): OnError => (process.env.HARAKA_TEST_ON_ERROR === 'continue' ? 'continue' : 'tempfail')

const hookName = (method: string): string => (method.startsWith('hook_') ? method.slice(5) : method)

function viaRunner(plugin: Record<string, any>, method: string, callArgs: unknown[]): Promise<HookResult> | undefined {
  const [target, ...params] = callArgs as [Record<string, unknown> | undefined, ...unknown[]]
  if (params.length > 1 || typeof target?.logdebug !== 'function' || typeof target.logcrit !== 'function')
    return undefined
  // The plugin's own next() arguments are reported as given (undefined stays undefined); only a crash or a timeout
  // takes the runner's verdict, which is what on_error decides.
  let given: HookResult | undefined
  const recorder = {
    name: plugin.name,
    timeout: plugin.timeout ?? 0,
    hook(next: (rc?: unknown, msg?: unknown) => void, ...rest: unknown[]) {
      return plugin[method].call(
        plugin,
        (rc?: unknown, msg?: unknown) => {
          given ??= { rc, msg }
          next(rc as number, msg)
        },
        ...rest,
      )
    },
  }
  // The runner sets `target.hook` as v3 does; a suite that set it first (a plugin serving several hooks) keeps it.
  const hook = typeof target.hook === 'string' ? target.hook : hookName(method)
  const runner = new HookRunner({ onError: kitOnError })
  runner.register(hook, recorder as never, 'hook')
  return Promise.resolve(runner.run(hook, target as never, params[0])).then((r) => {
    if (r === null) return { rc: undefined, msg: undefined }
    return r.failure === undefined && given !== undefined ? given : { rc: r.retval, msg: r.msg }
  })
}

/**
 * Calls one hook method. A 4.0-style hook (async, arity === asyncArity) returns its verdict; a 3.x hook calls next().
 * A throw or a rejected promise from the hook rejects, as in haraka-test-fixtures: this is a test helper, so the error
 * reaches the test.
 */
export function invoke(
  plugin: Record<string, any>,
  method: string,
  callArgs: unknown[],
  opts: { asyncArity?: number } = {},
): Promise<HookResult> {
  const fn = plugin[method]
  if (typeof fn !== 'function') return Promise.reject(new Error(`plugin '${plugin.name}' has no method '${method}'`))
  if (fn.constructor.name === 'AsyncFunction' && opts.asyncArity !== undefined && fn.length === opts.asyncArity) {
    return Promise.resolve(fn.call(plugin, ...callArgs)).then(normalize)
  }
  if (kitMode() === 'runner') {
    const run = viaRunner(plugin, method, callArgs)
    if (run !== undefined) return run
  }
  return new Promise((resolve, reject) => {
    let settled = false
    const next = (rc?: unknown, msg?: unknown) => {
      if (settled) return
      settled = true
      resolve({ rc, msg })
    }
    try {
      const returned = fn.call(plugin, next, ...callArgs)
      if (typeof returned?.then === 'function') returned.then(undefined, reject)
    } catch (err) {
      reject(err)
    }
  })
}
