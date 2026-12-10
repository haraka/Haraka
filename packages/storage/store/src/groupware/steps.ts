import type { AsyncGroupwareTables, GroupwareTables } from '../core/groupware-tables.ts'

type TableMethod = Exclude<keyof GroupwareTables, 'atomic'>

/** One table call an engine step asks its runner to make. */
export interface TableCall {
  readonly method: TableMethod
  readonly args: readonly unknown[]
}

/**
 * Engine logic as a generator of table calls. A runner answers each call from synchronous tables (memory, SQLite,
 * inside one group-commit transaction) or async ones (Postgres, inside one SQL transaction), so the groupware
 * semantics exist once for every driver.
 */
export type Step<T> = Generator<TableCall, T, unknown>

export type TableSteps = {
  readonly [K in TableMethod]: (...args: Parameters<GroupwareTables[K]>) => Step<ReturnType<GroupwareTables[K]>>
}

/** `yield* tables.collection(id)` inside a step: the call goes to whichever tables the runner holds. */
export const tables: TableSteps = new Proxy({} as TableSteps, {
  get: (_target, method) =>
    function* (...args: unknown[]): Step<unknown> {
      return yield { method: method as TableMethod, args }
    },
})

type Invoke = (call: TableCall) => unknown

function invoke(t: GroupwareTables | AsyncGroupwareTables): Invoke {
  return (call) => (t[call.method] as (...a: unknown[]) => unknown).apply(t, call.args as unknown[])
}

/** Runs a step against synchronous tables; the caller wraps it in `tables.atomic`. */
export function runSync<T>(step: Step<T>, t: GroupwareTables): T {
  const call = invoke(t)
  let r = step.next()
  while (!r.done) {
    let value: unknown
    try {
      value = call(r.value)
    } catch (err) {
      r = step.throw(err)
      continue
    }
    r = step.next(value)
  }
  return r.value
}

/** Runs a step against async tables; the caller wraps it in a transaction. */
export async function runAsync<T>(step: Step<T>, t: AsyncGroupwareTables): Promise<T> {
  const call = invoke(t)
  let r = step.next()
  while (!r.done) {
    let value: unknown
    try {
      value = await call(r.value)
    } catch (err) {
      r = step.throw(err)
      continue
    }
    r = step.next(value)
  }
  return r.value
}
