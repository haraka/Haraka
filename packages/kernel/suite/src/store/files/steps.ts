import type { AsyncFilesTables, FilesTables } from '../core/files-tables.ts'

type FilesTableMethod = Exclude<keyof FilesTables, 'atomic'>

/** One table call an engine step asks its runner to make. */
export interface FilesTableCall {
  readonly method: FilesTableMethod
  readonly args: readonly unknown[]
}

/**
 * Engine logic as a generator of table calls. A runner answers each call from synchronous tables (memory, SQLite,
 * inside one group-commit transaction) or async ones (Postgres, inside one SQL transaction), so the files semantics
 * exist once for every driver.
 */
export type FilesStep<T> = Generator<FilesTableCall, T, unknown>

export type FilesTableSteps = {
  readonly [K in FilesTableMethod]: (...args: Parameters<FilesTables[K]>) => FilesStep<ReturnType<FilesTables[K]>>
}

/** `yield* filesTables.node(id)` inside a step: the call goes to whichever tables the runner holds. */
export const filesTables: FilesTableSteps = new Proxy({} as FilesTableSteps, {
  get: (_target, method) =>
    function* (...args: unknown[]): FilesStep<unknown> {
      return yield { method: method as FilesTableMethod, args }
    },
})

type Invoke = (call: FilesTableCall) => unknown

function invoke(t: FilesTables | AsyncFilesTables): Invoke {
  return (call) => (t[call.method] as (...a: unknown[]) => unknown).apply(t, call.args as unknown[])
}

/** Runs a step against synchronous tables; the caller wraps it in `tables.atomic`. */
export function runFilesSync<T>(step: FilesStep<T>, t: FilesTables): T {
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
export async function runFilesAsync<T>(step: FilesStep<T>, t: AsyncFilesTables): Promise<T> {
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
