import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { withoutCoverage } from '../../conformance/lib/spawn.ts'
import { harakaBin } from '../lib/v3.ts'
import { MESSAGE } from './v4.ts'

/** v3's queue file: a 4-byte big-endian length, the TODOItem JSON, then the message (v3 outbound/qfile.js, todo.js). */
export function v3QueueFile(i: number, size: number, now: number): { name: string; bytes: Buffer } {
  const addr = (user: string, host: string) => ({ original: `<${user}@${host}>`, original_host: host, host, user })
  const todo = JSON.stringify({
    queue_time: now,
    domain: 'bench.test',
    rcpt_to: [addr(`u${i}`, 'bench.test')],
    mail_from: addr('bench', 'src.test'),
    notes: {},
    uuid: `BENCH${i}`,
    force_tls: false,
  })
  const head = Buffer.alloc(4)
  head.writeUInt32BE(Buffer.byteLength(todo))
  const uniq = randomBytes(4).toString('hex')
  return {
    name: `${now}_${now}_0_${process.pid}_${uniq}_${i}_bench`,
    bytes: Buffer.concat([head, Buffer.from(todo), Buffer.from(MESSAGE(i, size))]),
  }
}

const GET_MX = `exports.hook_get_mx = function (next, hmail, domain) {
  next(OK, { exchange: '127.0.0.1', port: Number(process.env.BENCH_SINK_PORT), priority: 10 })
}
`

/** A v3.4.2 instance whose queue holds `messages` files and whose get_mx points at the sink. */
export function writeV3Instance(
  dir: string,
  o: { port: number; smtpPort: number; messages: number; size: number; concurrency: number },
  bin = harakaBin,
) {
  fs.rmSync(dir, { recursive: true, force: true })
  execFileSync(process.execPath, [bin, '-i', dir], { stdio: 'pipe' })
  const files: Record<string, string> = {
    'log.ini': '[main]\nlevel=warn\ntimestamps=false\n',
    'smtp.ini': `[main]\nlisten=127.0.0.1:${o.smtpPort}\nnodes=0\n`,
    me: 'bench.v3\n',
    plugins: 'bench_mx\n',
    'outbound.ini': `[main]\nconcurrency_max=${o.concurrency}\nlocal_mx_ok=true\nenable_tls=false\n`,
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'config', name), text)
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'plugins', 'bench_mx.js'), GET_MX)
  const queue = path.join(dir, 'queue')
  fs.mkdirSync(queue, { recursive: true })
  const now = Date.now()
  for (let i = 0; i < o.messages; i++) {
    const f = v3QueueFile(i, o.size, now)
    fs.writeFileSync(path.join(queue, f.name), f.bytes)
  }
}

/** CPU seconds a process has used. On Linux ps prints whole seconds, so there it reads /proc. */
export function cpuSeconds(pid: number, linux = process.platform === 'linux'): number {
  if (linux) return parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))
  return parseCpuTime(execFileSync('ps', ['-o', 'time=', '-p', String(pid)]).toString())
}

/** `/proc/<pid>/stat`: utime + stime, fields 14 and 15 after the parenthesised comm, in USER_HZ (100) ticks. */
export function parseProcStat(text: string): number {
  const fields = text.slice(text.lastIndexOf(')') + 2).split(' ')
  return (Number(fields[11]) + Number(fields[12])) / 100
}

/** ps `time`: `[[dd-]hh:]mm:ss[.cc]`, in seconds. */
export function parseCpuTime(text: string): number {
  const out = text.trim()
  const [rest, days] = out.includes('-') ? (out.split('-').reverse() as [string, string]) : [out, '0']
  return Number(days) * 86400 + rest.split(':').reduce((acc, part) => acc * 60 + Number(part), 0)
}

export function startV3(dir: string, sinkPort: number, bin = harakaBin): ChildProcess {
  return spawn(process.execPath, [bin, '-c', dir], {
    env: withoutCoverage({ ...process.env, BENCH_SINK_PORT: String(sinkPort) }),
    stdio: ['ignore', 'ignore', 'pipe'],
  })
}
