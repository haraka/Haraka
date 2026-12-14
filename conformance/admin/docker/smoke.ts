import { execFile } from 'node:child_process'
import net from 'node:net'
import tls from 'node:tls'
import { promisify } from 'node:util'
import { docker, runDetached } from '../../lib/docker.ts'
import { parsePublishedPort } from '../acme/pebble.ts'

/**
 * Smoke test of the official image (packages/kernel/suite/docker): first start runs `haraka quickstart`, then the suite
 * answers EHLO on 25 and 587, SMTP submission (implicit TLS, AUTH), IMAPS and HTTPS /admin and /webmail from a
 * read-only root file system as `node`, and `docker exec … haraka-suite` finds the CLI. The docker workflow runs it.
 *   docker build -f packages/kernel/suite/docker/Dockerfile -t haraka:4 . && node conformance/admin/docker/smoke.ts haraka:4
 */
export const SMOKE_PORTS = [25, 587, 465, 993, 443] as const

export function smokeRunArgs(image: string, volume: string): string[] {
  return [
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '-v',
    `${volume}:/data`,
    '-e',
    'HARAKA_DOMAIN=example.test',
    ...SMOKE_PORTS.flatMap((p) => ['-p', `127.0.0.1::${p}`]),
    image,
  ]
}

export interface SmokeStep {
  readonly step: string
  readonly ok: boolean
  readonly detail: string
}

export const smokeSummary = (steps: readonly SmokeStep[]): string =>
  steps.map((s) => `${s.ok ? 'ok  ' : 'FAIL'} ${s.step}${s.detail ? `: ${s.detail}` : ''}`).join('\n')

// Needs Docker and a built image: the docker workflow, or by hand.
/* node:coverage disable */
async function dialog(
  port: number,
  lines: readonly [string, RegExp][],
  greeting: RegExp,
  secure = true,
): Promise<string> {
  const socket = secure
    ? tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, servername: 'mail.example.test' })
    : net.connect({ host: '127.0.0.1', port })
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', (d: string) => {
    buf += d
  })
  const until = async (re: RegExp) => {
    for (let i = 0; i < 300; i++) {
      if (re.test(buf)) return
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new Error(`waiting for ${re}: ${buf.slice(-300)}`)
  }
  try {
    await until(greeting)
    for (const [line, expect] of lines) {
      buf = ''
      socket.write(`${line}\r\n`)
      await until(expect)
    }
    return buf
  } finally {
    socket.destroy()
  }
}

export async function runSmoke(image: string): Promise<SmokeStep[]> {
  const steps: SmokeStep[] = []
  const step = async (name: string, fn: () => Promise<string>) => {
    try {
      steps.push({ step: name, ok: true, detail: await fn() })
    } catch (err) {
      steps.push({ step: name, ok: false, detail: (err as Error).message })
    }
  }
  const volume = `s-admin-smoke-${process.pid}`
  const container = await runDetached('s-admin-smoke', smokeRunArgs(image, volume))
  try {
    const port = async (p: number) => parsePublishedPort(await docker(['port', container.name, String(p)]))
    await step('quickstart on first start, server listening', async () => {
      for (let i = 0; i < 120; i++) {
        const logs = await promisify(execFile)('docker', ['logs', container.name]).then((r) => r.stdout + r.stderr)
        if (/listening: /.test(logs)) return 'Haraka is set up; listening'
        if (/Error|EACCES|exited/.test(logs) && !/Haraka is set up/.test(logs)) throw new Error(logs.slice(-500))
        await new Promise((r) => setTimeout(r, 500))
      }
      throw new Error('no "listening" line within 60 s')
    })
    let password = ''
    await step('the admin password is in /data/admin.password (0600)', async () => {
      password = (await docker(['exec', container.name, 'cat', '/data/admin.password'])).trim()
      const mode = (await docker(['exec', container.name, 'stat', '-c', '%a', '/data/admin.password'])).trim()
      // generatedPassword(): 20 characters of its alphabet, which has no l
      if (mode !== '600' || !/^[a-km-z2-9]{20}$/.test(password)) throw new Error(`mode ${mode}`)
      return mode
    })
    for (const p of [25, 587]) {
      await step(`SMTP ${p}: EHLO offers STARTTLS`, async () => {
        const out = await dialog(await port(p), [['EHLO smoke.test', /^250 /m]], /^220 /m, false)
        if (!/^250[- ]STARTTLS/m.test(out)) throw new Error(out)
        return 'STARTTLS'
      })
    }
    const auth = Buffer.from(`\0admin@example.test\0${password}`).toString('base64')
    await step('SMTP submission 465: AUTH PLAIN, message to postmaster', async () => {
      await dialog(
        await port(465),
        [
          ['EHLO smoke.test', /^250 /m],
          [`AUTH PLAIN ${auth}`, /^235 /m],
          ['MAIL FROM:<admin@example.test>', /^250 /m],
          ['RCPT TO:<postmaster@example.test>', /^250 /m],
          ['DATA', /^354 /m],
          [
            'From: admin@example.test\r\nTo: postmaster@example.test\r\nSubject: docker smoke\r\n\r\nhello\r\n.',
            /^250 /m,
          ],
        ],
        /^220 /m,
      )
      return 'accepted'
    })
    await step('IMAPS 993: LOGIN, the message is in INBOX', async () => {
      for (let i = 0; i < 40; i++) {
        const out = await dialog(
          await port(993),
          [
            [`a LOGIN admin@example.test ${password}`, /^a OK/m],
            ['b SELECT INBOX', /^b OK/m],
            ['c SEARCH SUBJECT "docker smoke"', /^c OK/m],
          ],
          /^\* OK/m,
        )
        if (/^\* SEARCH \d/m.test(out)) return 'found'
        await new Promise((r) => setTimeout(r, 250))
      }
      throw new Error('not delivered')
    })
    await step('HTTPS 443: /admin/ and /webmail/', async () => {
      const p = await port(443)
      const get = (path: string) =>
        promisify(execFile)('curl', [
          '-ks',
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          `https://127.0.0.1:${p}${path}`,
        ]).then((r) => r.stdout)
      const codes = `${await get('/admin/')} ${await get('/webmail/')}`
      if (codes !== '200 200') throw new Error(codes)
      return codes
    })
    await step('the CLI is on PATH: haraka-suite config check', async () => {
      const out = (await docker(['exec', container.name, 'haraka-suite', 'config', 'check', '-c', '/data'])).trim()
      if (!out.startsWith('config OK (/data/config)')) throw new Error(out)
      return out
    })
    await step('runs as node with a read-only root', async () => {
      const id = (await docker(['exec', container.name, 'id', '-un'])).trim()
      const ro = await docker(['exec', container.name, 'sh', '-c', 'touch /app/x 2>&1 || true'])
      if (id !== 'node' || !/Read-only/i.test(ro)) throw new Error(`${id}; ${ro.trim()}`)
      return `${id}; ${ro.trim()}`
    })
  } finally {
    await container.stop()
    await docker(['volume', 'rm', '-f', volume]).catch(() => '')
  }
  return steps
}

if (import.meta.main) {
  const steps = await runSmoke(process.argv[2] ?? 'haraka:4')
  process.stdout.write(`${smokeSummary(steps)}\n`)
  process.exitCode = steps.every((s) => s.ok) ? 0 : 1
}
/* node:coverage enable */
