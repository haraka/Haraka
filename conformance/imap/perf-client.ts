import { type ChildProcess, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { RawImap } from '../clients/imap-raw.ts'

export interface CommandResult {
  /** Client-side wall time from writing the command to reading its tagged reply. */
  readonly ms: number
  readonly lines: number
  readonly bytes: number
  readonly tagged: string
  /** The first lines, cut at 200 characters, for the report. */
  readonly head: readonly string[]
}

/** The perf client: many logged-in connections, each running one command at a time. */
export interface PerfClient {
  /** Opens and logs in `count` more connections; resolves with their indexes. */
  connect(count: number, user: string, pass: string): Promise<number[]>
  run(conn: number, command: string): Promise<CommandResult>
  close(): Promise<void>
}

const CONNECT_PARALLEL = 20

export function inlineClient(port: number): PerfClient {
  const conns: RawImap[] = []
  const open = async (user: string, pass: string): Promise<RawImap> => {
    const c = new RawImap(port)
    await c.greeting
    const reply = (await c.run(`LOGIN ${user} ${pass}`)).at(-1) ?? ''
    if (!/^T\d+ OK/.test(reply)) throw new Error(`LOGIN failed: ${reply}`)
    return c
  }
  return {
    async connect(count, user, pass) {
      const first = conns.length
      for (let done = 0; done < count; done += CONNECT_PARALLEL) {
        const batch = Math.min(CONNECT_PARALLEL, count - done)
        conns.push(...(await Promise.all(Array.from({ length: batch }, () => open(user, pass)))))
      }
      return Array.from({ length: count }, (_, i) => first + i)
    },
    async run(conn, command) {
      const c = conns[conn]
      if (!c) throw new Error(`no connection ${conn}`)
      const t = performance.now()
      const lines = await c.run(command)
      const ms = performance.now() - t
      let bytes = 0
      for (const line of lines) bytes += line.length + 2
      return {
        ms,
        lines: lines.length,
        bytes,
        tagged: lines.at(-1) ?? '',
        head: lines.slice(0, 3).map((l) => l.slice(0, 200)),
      }
    },
    async close() {
      for (const c of conns.splice(0)) {
        c.close()
        await c.closed
      }
    },
  }
}

interface Request {
  readonly id: number
  readonly op: 'connect' | 'run' | 'close'
  readonly args: readonly unknown[]
}

type Reply =
  | { readonly id: number; readonly ok: true; readonly value: unknown }
  | { readonly id: number; readonly ok: false; readonly error: string }

/**
 * The same client in a child process, so its parsing never shows up in the server's event-loop measurements and
 * its sockets and buffers stay out of the server's RSS.
 */
export async function forkedClient(port: number): Promise<PerfClient> {
  const child: ChildProcess = fork(fileURLToPath(import.meta.url), [String(port)], { stdio: 'inherit' })
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  let next = 0
  child.on('message', (m: Reply) => {
    const w = waiting.get(m.id)
    waiting.delete(m.id)
    if (m.ok) w?.resolve(m.value)
    else w?.reject(new Error(m.error))
  })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  const call = <T>(op: Request['op'], ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const id = next++
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject })
      child.send({ id, op, args } satisfies Request)
    })
  return {
    connect: (count, user, pass) => call('connect', count, user, pass),
    run: (conn, command) => call('run', conn, command),
    async close() {
      await call('close')
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.disconnect()
      await exited
    },
  }
}

/** The child side of `forkedClient`: requests over IPC, answered by an inline client. */
export function serveClient(port: number, channel: NodeJS.Process): void {
  const client = inlineClient(port)
  channel.on('message', async (req: Request) => {
    try {
      const fn = client[req.op] as (...a: unknown[]) => Promise<unknown>
      channel.send?.({ id: req.id, ok: true, value: await fn(...req.args) } satisfies Reply)
    } catch (err) {
      channel.send?.({ id: req.id, ok: false, error: (err as Error).message } satisfies Reply)
    }
  })
}

if (import.meta.main) serveClient(Number(process.argv[2]), process)
