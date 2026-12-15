import { type ChildProcess, fork } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { unusedPort } from '../../conformance/auth/ports.ts'
import { runPartitioned } from './partitioned.ts'
import { cpuSeconds, startV3, writeV3Instance } from './v3.ts'

const here = import.meta.dirname

interface Sink {
  readonly port: number
  readonly hookPort: number
  count(): Promise<{ count: number; connections: number }>
  stop(): Promise<void>
}

async function startSinkProcess(): Promise<Sink> {
  const child = fork(path.join(here, 'sink.ts'))
  const { port, hookPort } = await new Promise<{ port: number; hookPort: number }>((resolve) =>
    child.once('message', resolve),
  )
  return {
    port,
    hookPort,
    count: () =>
      new Promise((resolve) => {
        child.once('message', (m: { count: number; connections: number }) => resolve(m))
        child.send({ cmd: 'count' })
      }),
    stop: () =>
      new Promise((resolve) => {
        child.once('exit', () => resolve())
        child.send({ cmd: 'stop' })
      }),
  }
}

export interface Result {
  readonly target: 'v4' | 'v3'
  readonly messages: number
  readonly ms: number
  readonly msgPerSec: number
  readonly cpuMsPerMsg: number
  readonly connections: number
}

async function runV4(
  sink: Sink,
  o: {
    messages: number
    size: number
    concurrency: number
    queue: 'fs' | 'fs-nofsync' | 'memory'
    shaping: boolean
    events: boolean
    eventSink: 'file' | 'webhook'
    workers: number
    mode: 'drain' | 'relay'
  },
  entry: string,
): Promise<Result> {
  if (o.workers > 0) {
    const r = await runPartitioned(
      { ...o, port: sink.port, fsync: o.queue !== 'fs-nofsync' },
      async () => (await sink.count()).count,
    )
    return {
      target: 'v4',
      messages: o.messages,
      ms: r.ms,
      msgPerSec: (o.messages * 1000) / r.ms,
      cpuMsPerMsg: r.cpuMs / o.messages,
      connections: 0,
    }
  }
  const before = await sink.count()
  const child: ChildProcess = fork(entry, [JSON.stringify({ port: sink.port, hookPort: sink.hookPort, ...o })])
  const r = await new Promise<{ ms: number; cpuMs: number }>((resolve, reject) => {
    child.once('message', (m: { ms: number; cpuMs: number }) => resolve(m))
    child.once('exit', (code) => code && reject(new Error(`v4 exited ${code}`)))
  })
  const after = await sink.count()
  return {
    target: 'v4',
    messages: o.messages,
    ms: r.ms,
    msgPerSec: (o.messages * 1000) / r.ms,
    cpuMsPerMsg: r.cpuMs / o.messages,
    connections: after.connections - before.connections,
  }
}

async function runV3(
  sink: Sink,
  o: { messages: number; size: number; concurrency: number },
  bin: string | undefined,
  limitMs: number,
): Promise<Result> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-outbound-v3-'))
  try {
    writeV3Instance(dir, { port: sink.port, smtpPort: await unusedPort(), ...o }, bin)
    const before = await sink.count()
    const t0 = performance.now()
    const child = startV3(dir, sink.port, bin)
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d
    })
    for (;;) {
      const now = await sink.count()
      if (now.count - before.count >= o.messages) break
      if (child.exitCode !== null) throw new Error(`v3 exited ${child.exitCode}: ${stderr.slice(-2000)}`)
      if (performance.now() - t0 > limitMs) {
        child.kill('SIGTERM')
        throw new Error(`v3 delivered ${now.count - before.count} of ${o.messages} in ${limitMs} ms`)
      }
      await new Promise((r) => setTimeout(r, 20))
    }
    const ms = performance.now() - t0
    const cpu = cpuSeconds(child.pid as number) * 1000
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
    const after = await sink.count()
    return {
      target: 'v3',
      messages: o.messages,
      ms,
      msgPerSec: (o.messages * 1000) / ms,
      cpuMsPerMsg: cpu / o.messages,
      connections: after.connections - before.connections,
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/**
 * `node bench/outbound/run.ts [--messages 2000] [--size 4096] [--concurrency 10] [--queue fs|fs-nofsync|memory] [--shaping]
 * [--events [--event-sink file|webhook]] [--workers n [--mode drain|relay]]`: the same queued messages drained by
 * v4 outbound and by Haraka v3.4.2 to one v4-engine sink in its own process. v3's time includes its start-up and queue
 * load (it delivers its queue at boot); v4's starts with a filled FS queue. `--workers` runs v4 as the workers of
 * `smtp.ini nodes = n` do: n processes on one partitioned FS queue (`partitioned.ts`).
 */
/** `v3Bin` and `v4Entry` replace Haraka v3 and the v4 child in tests. */
export async function main(argv: string[], v3Bin?: string, v4Entry = path.join(here, 'v4.ts')): Promise<Result[]> {
  const { values } = parseArgs({
    args: argv,
    options: {
      messages: { type: 'string', default: '2000' },
      size: { type: 'string', default: '4096' },
      concurrency: { type: 'string', default: '10' },
      only: { type: 'string' },
      queue: { type: 'string', default: 'fs' },
      /** v4 with traffic shaping on (the shipped rules), to compare with a run without. */
      shaping: { type: 'boolean', default: false },
      /** v4 with delivery event export on (every type), to compare with a run without. */
      events: { type: 'boolean', default: false },
      /** Where export sends the events: an NDJSON file, or a webhook to the sink process. */
      'event-sink': { type: 'string', default: 'file' },
      /** v4 only: this many worker processes share one partitioned FS queue, as with `smtp.ini nodes`. */
      workers: { type: 'string', default: '0' },
      /** With `--workers`: `drain` a filled queue, or `relay` (enqueue while delivering). */
      mode: { type: 'string', default: 'drain' },
      /** Give up on v3 after this many ms. */
      'v3-limit': { type: 'string', default: '600000' },
    },
  })
  const o = {
    messages: Number(values.messages),
    size: Number(values.size),
    concurrency: Number(values.concurrency),
    queue: values.queue as 'fs' | 'fs-nofsync' | 'memory',
    shaping: values.shaping,
    events: values.events,
    eventSink: values['event-sink'] as 'file' | 'webhook',
    workers: Number(values.workers),
    mode: values.mode as 'drain' | 'relay',
  }
  const sink = await startSinkProcess()
  try {
    const results: Result[] = []
    if (values.only !== 'v3') results.push(await runV4(sink, o, v4Entry))
    if (values.only !== 'v4') results.push(await runV3(sink, o, v3Bin, Number(values['v3-limit'])))
    for (const r of results) {
      process.stdout.write(
        `${r.target}  ${r.messages} msgs  ${r.ms.toFixed(0)} ms  ${r.msgPerSec.toFixed(0)} msg/s  ${r.cpuMsPerMsg.toFixed(3)} CPU ms/msg  ${r.connections} connections\n`,
      )
    }
    const [v4, v3] = results
    if (v4 && v3) {
      process.stdout.write(
        `v4/v3: throughput ${(v4.msgPerSec / v3.msgPerSec).toFixed(2)}x, CPU per message ${(v3.cpuMsPerMsg / v4.cpuMsPerMsg).toFixed(2)}x less\n`,
      )
    }
    return results
  } finally {
    await sink.stop()
  }
}

if (import.meta.main) await main(process.argv.slice(2))
