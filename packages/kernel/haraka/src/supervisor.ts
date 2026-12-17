import { type ChildProcess, fork } from 'node:child_process'
import cluster from 'node:cluster'
import { randomBytes } from 'node:crypto'
import { HarakaError, type Logger } from '#core'
import { MemoryShapingCoordinator, type ShapingBackend, shapingHub } from '#outbound'
import { isQueueHint, type QueueAdminOp, type QueueHintTarget } from '#queue'
import { REUSEPORT_ENV } from '#wire'
import { mergeSnapshots, type MetricsSnapshot, type Registry, renderSnapshot } from './metrics.ts'

export interface SupervisorOptions {
  readonly workers: number
  /** The worker entry (the CLI) and its arguments. */
  readonly exec: string
  readonly args: readonly string[]
  readonly drainMs: number
  readonly log: Logger
  /** `reuseport`: independent processes, the kernel balances accepts (Linux); `cluster`: round-robin via the primary. */
  readonly mode?: 'reuseport' | 'cluster'
  /**
   * Restart a worker that exits on its own after this delay, doubling with each crash of that worker (max 30 s); a
   * worker that ran 30 times this long starts again from it.
   */
  readonly restartDelayMs?: number
  readonly platform?: NodeJS.Platform
  /** The automated-backoff coordinator every worker reports to: a cluster backend, or one in this process. */
  readonly shaping?: ShapingBackend
}

export interface Supervisor {
  readonly pids: () => readonly number[]
  /** SIGTERM to every worker, then SIGKILL after the drain deadline (+5 s); resolves when all have exited. */
  stop(): Promise<void>
  /** SIGHUP to every worker: config reload. A starting worker gets it once it reports `WORKER_READY`. */
  reload(): void
  /** v3 SIGUSR2: one worker at a time drains (SIGTERM) and a fresh one replaces it as soon as it exits. */
  restart(): Promise<void>
  /**
   * Settles once a worker exited `FAILED_STARTS` times in a row before it was ready (a config error, an unreadable
   * key): restarting it cannot help, and the process should exit non-zero so its service manager sees the failure.
   */
  readonly failed: Promise<void>
}

export const FAILED_STARTS = 5

export interface SendableProcess {
  readonly connected: boolean
  send(message: Parameters<ChildProcess['send']>[0], callback?: (error: Error | null) => void): boolean
}

/** Sends over IPC without throwing or emitting an unhandled error if the worker closed its channel mid-write. */
export function safeSend(proc: SendableProcess, msg: unknown): boolean {
  if (!proc.connected) return false
  try {
    proc.send(msg as Parameters<ChildProcess['send']>[0], (err) => {
      // A worker exiting mid-write triggers EPIPE/ERR_IPC_CHANNEL_CLOSED; ignore so the supervisor stays up.
      void err
    })
    return true
  } catch {
    return false
  }
}

interface Child {
  readonly kill: (signal: NodeJS.Signals) => void
  readonly pid: number | undefined
  readonly send: (msg: unknown) => boolean
  readonly onExit: (fn: (code: number | null, signal: NodeJS.Signals | null) => void) => void
  readonly onMessage: (fn: (msg: unknown) => void) => void
}

const wrap = (c: ChildProcess | { process: ChildProcess; kill(sig?: string): void }): Child => {
  const proc = 'process' in c ? c.process : c
  return {
    kill: (sig) => proc.kill(sig),
    get pid() {
      return proc.pid
    },
    send: (msg) => safeSend(proc, msg),
    onExit: (fn) => proc.once('exit', fn),
    onMessage: (fn) => proc.on('message', fn),
  }
}

/**
 * A worker's V8 young generation, per semi-space. V8 sizes it for a process alone on the machine, and N workers each
 * kept ~100 MB of it under load; with 8 MiB a relay worker peaked at ~125 MB instead of ~230 MB, at the same CPU per
 * message.
 */
export const WORKER_SEMI_SPACE_MB = 8

/** The workers' Node flags: the supervisor's, plus the semi-space cap unless the operator set one. */
export function workerExecArgv(execArgv: readonly string[], nodeOptions = process.env.NODE_OPTIONS ?? ''): string[] {
  const set = [...execArgv, ...nodeOptions.split(/\s+/)].some((a) =>
    a.replaceAll('_', '-').startsWith('--max-semi-space-size'),
  )
  return set ? [...execArgv] : [...execArgv, `--max-semi-space-size=${WORKER_SEMI_SPACE_MB}`]
}

/** The process that logs one-time startup warnings: a single process, or worker 1 of a supervisor. */
export const firstProcess = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env.HARAKA_WORKER === undefined || env.HARAKA_WORKER === '1'

/**
 * The title `ps` shows. On Linux it also names the main thread, which `ss -p` and `top` show: Node 24 names it
 * MainThread. The kernel keeps 15 characters of a thread name.
 */
export const processTitle = (env: NodeJS.ProcessEnv = process.env): string =>
  env.HARAKA_WORKER === undefined ? 'haraka' : `haraka worker ${env.HARAKA_WORKER}`

/** True in a worker a supervisor started (smtp.ini nodes > 0): it shares the supervisor's store processes. */
export const supervisedWorker = (env: NodeJS.ProcessEnv = process.env): boolean => env.HARAKA_WORKER !== undefined

/**
 * A worker's side of `hintQueue`: the supervisor passes every `QUEUE_HINT` to every worker, and this hands it to the
 * worker's queue store. Returns the step that stops listening.
 */
export function listenForQueueHints(
  hint: (target: QueueHintTarget) => Promise<void> | undefined,
  onError: (err: Error) => void,
  channel: Pick<NodeJS.Process, 'on' | 'off'> = process,
): () => void {
  const onMessage = (msg: unknown) => {
    if (isQueueHint(msg)) hint(msg.target)?.catch(onError)
  }
  channel.on('message', onMessage)
  return () => void channel.off('message', onMessage)
}

/**
 * What a worker sends its supervisor once it handles SIGHUP. Until then SIGHUP's default action would end it, so a
 * reload waits for this message.
 */
export const WORKER_READY = 'haraka:ready'

export const METRICS_SCRAPE = 'haraka:metrics:scrape'
export const METRICS_COLLECT = 'haraka:metrics:collect'
export const METRICS_SNAPSHOT = 'haraka:metrics:snapshot'
export const METRICS_REPLY = 'haraka:metrics:reply'

export interface IpcChannel {
  send(msg: unknown): void
  on(event: 'message', fn: (msg: unknown) => void): void
  off(event: 'message', fn: (msg: unknown) => void): void
}

export interface WorkerMetricsBridge {
  scrape(): Promise<string>
  close(): void
}

/**
 * Worker-side IPC bridge for multi-worker `/api/v1/metrics` aggregation: responds to supervisor `METRICS_COLLECT`
 * requests with this worker's snapshot and forwards incoming scrapes to the supervisor so Prometheus sees totals
 * across every worker (even under SO_REUSEPORT).
 */
export function createWorkerMetricsBridge(
  registry: Registry,
  channel: IpcChannel = {
    send: (m) => process.send?.(m),
    on: (ev, fn) => void process.on(ev, fn),
    off: (ev, fn) => void process.off(ev, fn),
  },
  timeoutMs = 2500,
): WorkerMetricsBridge {
  const pending = new Map<string, { resolve: (text: string) => void; timer: ReturnType<typeof setTimeout> }>()
  const onMessage = (msg: unknown) => {
    if (typeof msg !== 'object' || msg === null) return
    const m = msg as { type?: string; id?: string; text?: string }
    if (m.type === METRICS_COLLECT && typeof m.id === 'string') {
      registry
        .collect()
        .then((snapshot) => channel.send({ type: METRICS_SNAPSHOT, id: m.id, snapshot }))
        .catch(() => channel.send({ type: METRICS_SNAPSHOT, id: m.id, snapshot: registry.snapshot() }))
    } else if (m.type === METRICS_REPLY && typeof m.id === 'string' && typeof m.text === 'string') {
      const p = pending.get(m.id)
      if (!p) return
      pending.delete(m.id)
      clearTimeout(p.timer)
      p.resolve(m.text)
    }
  }
  channel.on('message', onMessage)
  return {
    scrape() {
      const id = randomBytes(8).toString('hex')
      return new Promise<string>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          void registry.render().then(resolve)
        }, timeoutMs)
        timer.unref()
        pending.set(id, { resolve, timer })
        channel.send({ type: METRICS_SCRAPE, id })
      })
    },
    close() {
      channel.off('message', onMessage)
      for (const [, p] of pending) {
        clearTimeout(p.timer)
        void registry.render().then(p.resolve)
      }
      pending.clear()
    },
  }
}

export const QUEUE_ADMIN = 'haraka:queue:admin'
export const QUEUE_ADMIN_REPLY = 'haraka:queue:admin:reply'

/** An admin change for the worker owning `partition` of `count` (`FsQueueStoreOptions.admin`). */
export interface QueueAdminMessage {
  readonly type: typeof QUEUE_ADMIN
  readonly id: string
  readonly partition: number
  readonly count: number
  readonly op: QueueAdminOp
  readonly args: readonly unknown[]
}

export interface QueueAdminReply {
  readonly type: typeof QUEUE_ADMIN_REPLY
  readonly id: string
  readonly result?: unknown
  readonly error?: { readonly code: string; readonly message: string; readonly temporary: boolean }
}

const isQueueAdmin = (m: { type?: unknown; id?: unknown }): m is QueueAdminMessage =>
  m.type === QUEUE_ADMIN && typeof m.id === 'string'
const isQueueAdminReply = (m: { type?: unknown; id?: unknown }): m is QueueAdminReply =>
  m.type === QUEUE_ADMIN_REPLY && typeof m.id === 'string'

const notResponding = (partition: number) => ({
  code: 'QUEUE_IO',
  message: `queue partition ${partition}: owner not responding`,
  temporary: true,
})

export interface QueueAdminBridge {
  /** Runs `op` in the worker owning `partition`; rejects with its error, or after the timeout. */
  ask(partition: number, op: QueueAdminOp, args: readonly unknown[]): Promise<unknown>
  close(): void
}

/**
 * Worker-side IPC for the admin changes of a partitioned FS queue: only a partition's owner knows its in-memory
 * leases, so a change of its items goes to it through the supervisor (`ask`), and this worker applies the changes
 * others send it (`apply`: the store's `applyAdmin`).
 */
export function createQueueAdminBridge(
  apply: (op: QueueAdminOp, args: readonly unknown[]) => Promise<unknown>,
  count: number,
  channel: IpcChannel = {
    send: (m) => process.send?.(m),
    on: (ev, fn) => void process.on(ev, fn),
    off: (ev, fn) => void process.off(ev, fn),
  },
  timeoutMs = 30_000,
): QueueAdminBridge {
  const pending = new Map<
    string,
    { partition: number; settle: (reply: QueueAdminReply) => void; timer: ReturnType<typeof setTimeout> }
  >()
  const onMessage = (msg: unknown) => {
    if (typeof msg !== 'object' || msg === null) return
    const m = msg as { type?: unknown; id?: unknown }
    if (isQueueAdmin(m)) {
      apply(m.op, m.args).then(
        (result) => channel.send({ type: QUEUE_ADMIN_REPLY, id: m.id, result } satisfies QueueAdminReply),
        (err: Error) => {
          const e = err as Partial<HarakaError>
          const error = { code: e.code ?? 'QUEUE_IO', message: err.message, temporary: e.temporary ?? false }
          channel.send({ type: QUEUE_ADMIN_REPLY, id: m.id, error } satisfies QueueAdminReply)
        },
      )
    } else if (isQueueAdminReply(m)) {
      pending.get(m.id)?.settle(m)
    }
  }
  channel.on('message', onMessage)
  return {
    ask(partition, op, args) {
      const id = randomBytes(8).toString('hex')
      return new Promise((resolve, reject) => {
        const settle = (reply: QueueAdminReply) => {
          pending.delete(id)
          clearTimeout(timer)
          if (!reply.error) resolve(reply.result)
          else reject(new HarakaError(reply.error.code, reply.error.message, { temporary: reply.error.temporary }))
        }
        const timer = setTimeout(
          () => settle({ type: QUEUE_ADMIN_REPLY, id, error: notResponding(partition) }),
          timeoutMs,
        )
        timer.unref()
        pending.set(id, { partition, settle, timer })
        channel.send({ type: QUEUE_ADMIN, id, partition, count, op, args } satisfies QueueAdminMessage)
      })
    },
    close() {
      channel.off('message', onMessage)
      for (const [id, p] of [...pending]) p.settle({ type: QUEUE_ADMIN_REPLY, id, error: notResponding(p.partition) })
    },
  }
}

/**
 * The primary process of 00 §3.2.6: it only supervises. It never loads plugins and never sits in the accept path:
 * on Linux each worker binds with SO_REUSEPORT; elsewhere (macOS dev) node:cluster shares the listen handle round
 * robin. Lines it logs carry the `[supervisor]` scope.
 */
export function supervise(opts: SupervisorOptions): Supervisor {
  const mode = opts.mode ?? ((opts.platform ?? process.platform) === 'linux' ? 'reuseport' : 'cluster')
  const baseDelay = opts.restartDelayMs ?? 1000
  const log = opts.log.child({ scope: 'supervisor', origin: 'supervisor' })
  const children = new Map<number, Child>()
  const crashes = new Map<number, number>()
  const startedAt = new Map<number, number>()
  // as long as the longest backoff at the default delay: a worker that stayed up that long is not crash-looping, so its
  // next crash starts the backoff over
  const stableMs = 30 * baseDelay
  const restarting = new Set<number>()
  // not unref'd: with the only worker gone, a pending restart is what keeps the supervisor (and its unit) running
  const pendingRestarts = new Set<ReturnType<typeof setTimeout>>()
  const ready = new Set<Child>()
  const reloadWhenReady = new Set<Child>()
  const scrapes = new Map<
    string,
    {
      readonly requester: Child
      readonly waiting: Set<Child>
      readonly snapshots: MetricsSnapshot[]
      readonly timer: ReturnType<typeof setTimeout>
    }
  >()
  /** Admin changes passed to the worker owning their partition, by id, until it answers. */
  const relays = new Map<string, { readonly requester: Child; readonly owner: Child }>()
  // a worker that is not running (restarting) has no leases to respect: fail at once, so nothing is applied later
  const relayAdmin = (m: QueueAdminMessage, requester: Child) => {
    const owner = m.count === opts.workers ? children.get(m.partition + 1) : undefined
    if (owner && ready.has(owner) && owner.send(m)) relays.set(m.id, { requester, owner })
    else
      requester.send({ type: QUEUE_ADMIN_REPLY, id: m.id, error: notResponding(m.partition) } satisfies QueueAdminReply)
  }
  let stopping = false
  const failedStarts = new Map<number, number>()
  const failed = Promise.withResolvers<void>()
  // one backoff coordinator for every worker: a provider throttles this host's IPs, whichever worker it answered
  const shaping = shapingHub(opts.shaping ?? new MemoryShapingCoordinator(), (msg) => {
    for (const c of ready) c.send(msg)
  })
  const finishScrape = (id: string) => {
    const s = scrapes.get(id)
    if (!s) return
    scrapes.delete(id)
    clearTimeout(s.timer)
    s.requester.send({ type: METRICS_REPLY, id, text: renderSnapshot(mergeSnapshots(s.snapshots)) })
  }
  const startScrape = (id: string, requester: Child) => {
    const targets = new Set<Child>(ready)
    if ([...children.values()].includes(requester)) targets.add(requester)
    const waiting = new Set<Child>(targets)
    const timer = setTimeout(() => finishScrape(id), 2000)
    timer.unref()
    scrapes.set(id, { requester, waiting, snapshots: [], timer })
    for (const target of targets) {
      if (!target.send({ type: METRICS_COLLECT, id })) waiting.delete(target)
    }
    if (waiting.size === 0) finishScrape(id)
  }
  const execArgv = workerExecArgv(process.execArgv)
  if (mode === 'cluster') {
    cluster.schedulingPolicy = cluster.SCHED_RR
    cluster.setupPrimary({ exec: opts.exec, args: [...opts.args], execArgv })
  }
  const start = (n: number) => {
    const env = {
      ...process.env,
      HARAKA_WORKER: String(n),
      HARAKA_WORKERS: String(opts.workers),
      ...(mode === 'reuseport' ? { [REUSEPORT_ENV]: '1' } : {}),
    }
    const child =
      mode === 'cluster'
        ? wrap(cluster.fork(env) as unknown as { process: ChildProcess; kill(sig?: string): void })
        : wrap(fork(opts.exec, [...opts.args], { env, execArgv, stdio: 'inherit' }))
    children.set(n, child)
    startedAt.set(n, Date.now())
    log.info(`worker ${n} started pid=${child.pid}`)
    child.onMessage((msg) => {
      if (msg === WORKER_READY) {
        ready.add(child)
        failedStarts.delete(n)
        log.info(`worker ${n} ready pid=${child.pid}`)
        if (reloadWhenReady.delete(child)) child.kill('SIGHUP')
        shaping.ready(child.send)
        return
      }
      if (typeof msg !== 'object' || msg === null || shaping.message(msg, child.send)) return
      if (isQueueHint(msg)) {
        for (const c of ready) c.send(msg)
        return
      }
      const m = msg as { type?: string; id?: string; snapshot?: MetricsSnapshot }
      if (isQueueAdmin(m)) relayAdmin(m, child)
      else if (isQueueAdminReply(m)) {
        const r = relays.get(m.id)
        if (r?.owner !== child) return
        relays.delete(m.id)
        r.requester.send(m)
      } else if (m.type === METRICS_SCRAPE && typeof m.id === 'string') {
        startScrape(m.id, child)
      } else if (m.type === METRICS_SNAPSHOT && typeof m.id === 'string' && Array.isArray(m.snapshot)) {
        const s = scrapes.get(m.id)
        if (!s?.waiting.delete(child)) return
        s.snapshots.push(m.snapshot)
        if (s.waiting.size === 0) finishScrape(m.id)
      }
    })
    child.onExit((code, signal) => {
      children.delete(n)
      const wasReady = ready.delete(child)
      shaping.gone(child.send)
      reloadWhenReady.delete(child)
      for (const [id, s] of [...scrapes]) {
        if (s.waiting.delete(child) && s.waiting.size === 0) finishScrape(id)
      }
      for (const [id, r] of [...relays]) {
        if (r.owner !== child && r.requester !== child) continue
        relays.delete(id)
        if (r.owner === child)
          r.requester.send({ type: QUEUE_ADMIN_REPLY, id, error: notResponding(n - 1) } satisfies QueueAdminReply)
      }
      if (stopping) return
      if (restarting.delete(n)) return start(n)
      const failures = wasReady ? 0 : (failedStarts.get(n) ?? 0) + 1
      failedStarts.set(n, failures)
      if (failures >= FAILED_STARTS) {
        log.error(
          `worker ${n} exited ${failures} times before it was ready; giving up (last exit code=${code} signal=${signal})`,
        )
        return failed.resolve()
      }
      const stable = Date.now() - (startedAt.get(n) as number) >= stableMs
      const crashed = (stable ? 0 : (crashes.get(n) ?? 0)) + 1
      crashes.set(n, crashed)
      const delay = Math.min(30_000, baseDelay * 2 ** (crashed - 1))
      log.error(`worker ${n} exited code=${code} signal=${signal}; restarting in ${delay} ms`)
      const timer = setTimeout(() => {
        pendingRestarts.delete(timer)
        start(n)
      }, delay)
      pendingRestarts.add(timer)
    })
  }
  for (let n = 1; n <= opts.workers; n++) start(n)
  return {
    failed: failed.promise,
    pids: () => [...children.values()].map((c) => c.pid as number),
    reload() {
      for (const c of children.values()) {
        if (ready.has(c)) c.kill('SIGHUP')
        else reloadWhenReady.add(c)
      }
    },
    async restart() {
      for (const [n, c] of [...children]) {
        const exited = new Promise<void>((resolve) => c.onExit(() => resolve()))
        restarting.add(n)
        log.info(`worker ${n} restarting`)
        c.kill('SIGTERM')
        await exited
      }
    },
    async stop() {
      stopping = true
      for (const timer of pendingRestarts) clearTimeout(timer)
      pendingRestarts.clear()
      shaping.close()
      for (const s of scrapes.values()) clearTimeout(s.timer)
      scrapes.clear()
      relays.clear()
      const exits = [...children.values()].map((c) => new Promise<void>((resolve) => c.onExit(() => resolve())))
      for (const c of children.values()) c.kill('SIGTERM')
      const timer = setTimeout(() => {
        for (const c of children.values()) c.kill('SIGKILL')
      }, opts.drainMs + 5000)
      await Promise.all(exits)
      clearTimeout(timer)
      log.info('all workers stopped')
    },
  }
}
