import { createContext } from 'preact'
import { useCallback, useContext, useEffect, useRef, useState } from 'preact/hooks'
import { describeError } from '../../src/admin-ui/format.ts'
import type { DomainStatus } from '../../src/admin-ui/dns-status.ts'
import type { Page } from '../../src/admin-ui/directory.ts'
import type { Access } from '../../src/admin-ui/nav.ts'
import type { AdminSession } from '../../src/admin-ui/session.ts'
import type { TodoCounts } from '../../src/admin-ui/todo.ts'

/** A store the UI can follow: the admin's own `Store` and the language holder's. */
interface Observable<S> {
  get(): S
  subscribe(listener: () => void): () => void
}

/** Re-renders when the selected slice changes (by `Object.is`). */
export function useStore<S extends object, T>(store: Observable<S>, select: (s: S) => T): T {
  const [, force] = useState(0)
  const selectRef = useRef(select)
  selectRef.current = select
  const value = select(store.get())
  const valueRef = useRef(value)
  valueRef.current = value
  useEffect(
    () =>
      store.subscribe(() => {
        if (!Object.is(selectRef.current(store.get()), valueRef.current)) force((n) => n + 1)
      }),
    [store],
  )
  return value
}

export interface AppContext {
  readonly session: AdminSession
  readonly access: Access
  readonly now: () => number
  navigate(hash: string): void
  /** A short confirmation in the status region. */
  notify(message: string): void
  /** The latest DNS check of every domain the user may see; null until loaded, or for plain users. */
  readonly dns: readonly DomainStatus[] | null
  /** What waits for the user (`GET /api/v1/todo`), the navigation's badges; null until loaded, or for plain users. */
  readonly todo: TodoCounts | null
  /** Reads the DNS status and the to-do counts again (after a check, a publish or a decision on a held post). */
  reloadStatus(): void
}

export const Ctx = createContext<AppContext | null>(null)

export function useApp(): AppContext {
  const ctx = useContext(Ctx)
  if (ctx === null) throw new Error('no app context')
  return ctx
}

export interface Loaded<T> {
  readonly data: T | undefined
  readonly error: string | null
  readonly loading: boolean
  reload(): void
}

/** Runs `load` on mount and whenever `deps` change; `reload()` runs it again. Late answers of older runs are dropped. */
export function useLoad<T>(load: () => Promise<T>, deps: readonly unknown[]): Loaded<T> {
  const [state, setState] = useState<{ data: T | undefined; error: string | null; loading: boolean }>({
    data: undefined,
    error: null,
    loading: true,
  })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    setState((s) => ({ ...s, loading: true }))
    load().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (err: unknown) => live && setState((s) => ({ data: s.data, error: describeError(err), loading: false })),
    )
    return () => {
      live = false
    }
  }, [...deps, tick])
  const reload = useCallback(() => setTick((n) => n + 1), [])
  return { ...state, reload }
}

/** Whether the onboard service runs: `undefined` while the probe is out. A probe that failed leaves each card to show its own error. */
export function useOnboardRunning(): boolean | undefined {
  const { session } = useApp()
  const probe = useLoad(() => session.onboard.running(), [session])
  return probe.data ?? (probe.error === null ? undefined : true)
}

/**
 * `useLoad` over a paged list: the first page when `deps` change, then `more()` appends the next one. A reload of the
 * first page drops the appended pages.
 */
export function usePaged<T>(
  load: (after: string | undefined) => Promise<Page<T>>,
  deps: readonly unknown[],
): Loaded<readonly T[]> & { readonly next: string | null; more(): Promise<void> } {
  const first = useLoad(() => load(undefined), deps)
  const [extra, setExtra] = useState<{ of: Page<T>; items: readonly T[]; next: string | null } | null>(null)
  const page = first.data
  const added = extra !== null && extra.of === page ? extra : null
  const next = added === null ? (page?.next ?? null) : added.next
  const more = async (): Promise<void> => {
    if (page === undefined || next === null) return
    const got = await load(next)
    setExtra({ of: page, items: [...(added?.items ?? []), ...got.items], next: got.next })
  }
  const data = page === undefined ? undefined : [...page.items, ...(added?.items ?? [])]
  return { data, error: first.error, loading: first.loading, reload: first.reload, next, more }
}

/** `value` once it has stayed the same for `ms`: a search box asks the server once per pause, not per key. */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return settled
}

/** An action with a busy flag and an error message; `run` resolves true when it succeeded. */
export function useAction(): {
  busy: boolean
  error: string | null
  run: (work: () => Promise<unknown>) => Promise<boolean>
  clear: () => void
} {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await work()
      return true
    } catch (err) {
      setError(describeError(err))
      return false
    } finally {
      setBusy(false)
    }
  }, [])
  return { busy, error, run, clear: () => setError(null) }
}

/** A form's named fields as strings. */
export function formValues(e: Event): Record<string, string> {
  e.preventDefault()
  const form = e.currentTarget as HTMLFormElement
  const out: Record<string, string> = {}
  for (const [k, v] of new FormData(form)) out[k] = typeof v === 'string' ? v : ''
  return out
}
