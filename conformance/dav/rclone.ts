import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { Writer } from '../../tools/lib/process.ts'
import { containerName, docker } from '../lib/docker.ts'
import { FILES_USER, type FilesTestServer, startFilesServer } from './files-server.ts'

/** rclone (MIT) runs as a client in a container: WEBDAV.md §12.4, rows O01 to O11. */
export const RCLONE_IMAGE = 'rclone/rclone:1.68.2'

/** The files `copy` sends: `SMALL` small ones in a few folders, and one of `BIG_BYTES`. */
export const SMALL = 40
export const BIG_BYTES = 6 * 1024 * 1024
/** Fixed past times, so the remote's modified times can be compared to the local ones. */
const MTIME = Date.UTC(2023, 10, 14, 22, 13, 20)

/** The tree rclone uploads: `d<i>/f<j>.txt` and `big.bin`, each with a time of its own. */
export function makeTree(root: string, small = SMALL, big = BIG_BYTES): string[] {
  const made: string[] = []
  for (let i = 0; i < small; i++) {
    const file = path.join(root, `d${i % 4}`, `f${i}.txt`)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `file ${i}\n`.repeat(i + 1))
    fs.utimesSync(file, new Date(MTIME + i * 1000), new Date(MTIME + i * 1000))
    made.push(path.relative(root, file))
  }
  const bigFile = path.join(root, 'big.bin')
  fs.writeFileSync(bigFile, Buffer.alloc(big, 7))
  fs.utimesSync(bigFile, new Date(MTIME), new Date(MTIME))
  return [...made, 'big.bin']
}

export interface Remote {
  readonly name: string
  readonly vendor: 'rclone' | 'other'
  readonly bearer?: string
}

export interface RcloneRun {
  readonly name: string
  readonly network?: string | undefined
  readonly work: string
  readonly url: string
  readonly user: string
  /** Obscured with `rclone obscure`. */
  readonly pass: string
  readonly remotes: readonly Remote[]
  readonly command: string
}

/** `docker run` arguments for one shell command that has the remotes configured through the environment. */
export function rcloneArgs(o: RcloneRun): string[] {
  const env = o.remotes.flatMap((r) => {
    const key = `RCLONE_CONFIG_${r.name.toUpperCase()}_`
    const set = [
      ['TYPE', 'webdav'],
      ['URL', o.url],
      ['VENDOR', r.vendor],
      ...(r.bearer
        ? [['BEARER_TOKEN', r.bearer]]
        : [
            ['USER', o.user],
            ['PASS', o.pass],
          ]),
    ] as const
    return set.flatMap(([k, v]) => ['-e', `${key}${k}=${v}`])
  })
  return [
    'run',
    '--rm',
    '--name',
    o.name,
    ...(o.network ? ['--network', o.network] : []),
    '-v',
    `${path.resolve(o.work)}:/data`,
    ...env,
    '--entrypoint',
    'sh',
    RCLONE_IMAGE,
    '-c',
    `${o.command} 2>&1`,
  ]
}

export interface Step {
  /** The row of WEBDAV.md §12.2.O it covers. */
  readonly row: string
  readonly command: string
  /** What is wrong with the output; empty when fine. */
  check(output: string): readonly string[]
}

const expectIncludes =
  (...needles: string[]) =>
  (output: string) =>
    needles.filter((n) => !output.includes(n)).map((n) => `missing ${JSON.stringify(n)}`)

/** `rclone lsl` lines as `[size, seconds-precision time, name]`. */
export function parseLsl(output: string): [number, string, string][] {
  const out: [number, string, string][] = []
  for (const line of output.split('\n')) {
    const m = /^\s*(\d+) (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\.\d+ (.+)$/.exec(line)
    if (m) out.push([Number(m[1]), m[2] as string, m[3] as string])
  }
  return out
}

const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ')

/** Remote times equal the local ones to the second (row O03). */
export function checkTimes(output: string, files: readonly string[]): readonly string[] {
  const remote = new Map(parseLsl(output).map(([, time, name]) => [name, time]))
  const wrong: string[] = []
  for (const [i, file] of files.entries()) {
    const want = stamp(MTIME + (file === 'big.bin' ? 0 : Number(/f(\d+)\.txt$/.exec(file)?.[1] ?? i)) * 1000)
    if (remote.get(file.split(path.sep).join('/')) !== want) wrong.push(`${file}: ${remote.get(file)} != ${want}`)
  }
  return wrong
}

export function steps(files: readonly string[]): readonly Step[] {
  const tree = 'dav:tree'
  return [
    { row: 'O02', command: `rclone copy /data/src ${tree} -v`, check: expectIncludes('Copied (new)') },
    { row: 'O01', command: `rclone lsd dav:`, check: expectIncludes('tree') },
    {
      row: 'O01',
      command: `rclone ls ${tree}`,
      check: (o) =>
        o.split('\n').filter((l) => /^\s*\d+ \S/.test(l)).length === files.length ? [] : [`not ${files.length} files`],
    },
    { row: 'O02', command: `rclone copy ${tree} /data/back -v`, check: expectIncludes('Copied (new)') },
    { row: 'O03', command: `rclone lsl ${tree}`, check: (o) => checkTimes(o, files) },
    { row: 'O04', command: `rclone copy /data/src ${tree} -v`, check: expectIncludes('There was nothing to transfer') },
    { row: 'O05', command: `rclone moveto ${tree}/d0/f0.txt ${tree}/moved.txt -v`, check: expectIncludes('Moved') },
    { row: 'O05', command: `rclone copyto ${tree}/moved.txt ${tree}/copied.txt -v`, check: expectIncludes('Copied') },
    { row: 'O05', command: `rclone cat ${tree}/copied.txt`, check: expectIncludes('file 0') },
    { row: 'O06', command: `echo streamed | rclone rcat ${tree}/streamed.txt`, check: () => [] },
    { row: 'O06', command: `rclone cat ${tree}/streamed.txt`, check: expectIncludes('streamed') },
    { row: 'O08', command: `rclone about dav:`, check: expectIncludes('Used:') },
    { row: 'O07', command: `rclone purge ${tree}/d1`, check: () => [] },
    { row: 'O09', command: `rclone copy /data/src other:tree-other -v`, check: expectIncludes('Copied (new)') },
    {
      row: 'O09',
      command: `rclone copy /data/src other:tree-other -v`,
      check: expectIncludes('There was nothing to transfer'),
    },
    {
      row: 'O10',
      command: `rclone ls bearer:tree-other`,
      check: (o) => (/^\s*\d+ \S/m.test(o) ? [] : ['empty listing']),
    },
    {
      row: 'O11',
      command: `rclone check /data/src other:tree-other --size-only`,
      check: expectIncludes('0 differences found'),
    },
  ]
}

export interface RcloneOptions {
  readonly host: string
  readonly network?: string
  readonly work: string
  readonly small?: number
  readonly big?: number
}

/** Runs the scenario against `server`; the failures, one line each. */
export async function runRclone(server: FilesTestServer, o: RcloneOptions, bin = 'docker'): Promise<string[]> {
  const src = path.join(o.work, 'src')
  fs.rmSync(o.work, { recursive: true, force: true })
  const files = makeTree(src, o.small ?? SMALL, o.big ?? BIG_BYTES)
  const url = `http://${o.host}:${server.port}/dav/files/${server.account}/`
  const base = { work: o.work, network: o.network, url, user: FILES_USER }
  const obscured = (
    await docker(['run', '--rm', '--entrypoint', 'rclone', RCLONE_IMAGE, 'obscure', server.appPassword], bin)
  ).trim()
  const remotes: Remote[] = [
    { name: 'dav', vendor: 'rclone' },
    { name: 'other', vendor: 'other' },
    { name: 'bearer', vendor: 'rclone', bearer: await server.token() },
  ]
  const failures: string[] = []
  for (const step of steps(files)) {
    let output: string
    try {
      output = await docker(
        rcloneArgs({
          ...base,
          name: containerName('haraka-v4-rclone'),
          pass: obscured,
          remotes,
          command: step.command,
        }),
        bin,
      )
    } catch (err) {
      const e = err as { stdout?: string }
      failures.push(`${step.row} ${step.command}: exit ${e.stdout ?? String(err)}`)
      continue
    }
    for (const problem of step.check(output)) failures.push(`${step.row} ${step.command}: ${problem}`)
  }
  failures.push(...compareTrees(src, path.join(o.work, 'back')).map((f) => `O02 round trip: ${f}`))
  return failures
}

/** Files that differ between two trees (rows O02: `diff -r`). */
export function compareTrees(a: string, b: string): string[] {
  const list = (root: string, dir = ''): string[] =>
    fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
      const rel = path.join(dir, e.name)
      return e.isDirectory() ? list(root, rel) : [rel]
    })
  const [left, right] = [list(a), fs.existsSync(b) ? list(b) : []]
  const wrong = [...new Set([...left, ...right])].filter((f) => {
    const [x, y] = [path.join(a, f), path.join(b, f)]
    return !fs.existsSync(x) || !fs.existsSync(y) || !fs.readFileSync(x).equals(fs.readFileSync(y))
  })
  return wrong
}

/**
 * usage: node conformance/dav/rclone.ts [--host host.docker.internal] [--network host] [--work dir]
 * Starts a server on an ephemeral port, runs rclone against it in containers, prints the failures. Exit 1 when any.
 */
export async function main(argv: string[], out: Writer = process.stdout, bin = 'docker'): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string' },
      network: { type: 'string' },
      work: { type: 'string', default: path.join(os.tmpdir(), `haraka-files-rclone-${process.pid}`) },
    },
  })
  const network = values.network
  const server = await startFilesServer({ host: network === 'host' ? '127.0.0.1' : '0.0.0.0' })
  try {
    const failures = await runRclone(
      server,
      {
        host: values.host ?? (network === 'host' ? '127.0.0.1' : 'host.docker.internal'),
        ...(network && { network }),
        work: values.work,
      },
      bin,
    )
    out.write(failures.length === 0 ? 'rclone: every row passed\n' : `${failures.join('\n')}\n`)
    return failures.length === 0 ? 0 : 1
  } finally {
    await server.close()
    fs.rmSync(values.work, { recursive: true, force: true })
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
