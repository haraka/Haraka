// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import { invoke } from './invoke.ts'
import { toAddress } from './helpers.ts'

type P = Record<string, any>

export function resolveMethod(plugin: P, hookName: string, explicit?: string) {
  if (explicit) return explicit
  const registered = plugin.hooks?.[hookName]
  if (registered?.length) return registered[0]
  for (const name of [`hook_${hookName}`, hookName]) {
    if (typeof plugin[name] === 'function') return name
  }
  throw new Error(
    `no method on plugin '${plugin.name}' for hook '${hookName}' (looked at plugin.hooks, hook_${hookName}, ${hookName})`,
  )
}

const noArg = (hook: string) => (plugin: P, conn: unknown, method?: string) =>
  invoke(plugin, resolveMethod(plugin, hook, method), [conn], { asyncArity: 1 })
const stringArg = (hook: string) => (plugin: P, conn: unknown, arg: unknown, method?: string) =>
  invoke(plugin, resolveMethod(plugin, hook, method), [conn, arg], { asyncArity: 2 })
const addressArg = (hook: string) => (plugin: P, conn: unknown, addr: unknown, params?: unknown, method?: string) => {
  // A string in the params slot is the 4-arg form's method override: params is always an object.
  if (typeof params === 'string' && method === undefined) {
    method = params
    params = undefined
  }
  return invoke(plugin, resolveMethod(plugin, hook, method), [conn, [toAddress(addr), params ?? {}]], { asyncArity: 2 })
}

export const callConnect = noArg('connect')
export const callHelo = stringArg('helo')
export const callEhlo = stringArg('ehlo')
export const callMail = addressArg('mail')
export const callRcpt = addressArg('rcpt')
export const callRcptOk = (plugin: P, conn: unknown, rcpt: unknown, method?: string) =>
  invoke(plugin, resolveMethod(plugin, 'rcpt_ok', method), [conn, toAddress(rcpt)], { asyncArity: 2 })
export const callData = noArg('data')
export const callDataPost = noArg('data_post')
export const callQueue = noArg('queue')
export const callQueueOk = (plugin: P, conn: unknown, msg: unknown, method?: string) =>
  invoke(plugin, resolveMethod(plugin, 'queue_ok', method), [conn, msg], { asyncArity: 2 })
export const callDisconnect = noArg('disconnect')
export { toAddress }
