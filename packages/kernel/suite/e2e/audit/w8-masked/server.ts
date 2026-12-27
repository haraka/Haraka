import { generateKeyPairSync } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as listen, type Server as NetServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { buildSmimeFiles } from './fixtures.ts'
import { ALL_USERS, aliasOf, DOMAIN, PASSWORD, READERS, SMIME_USERS } from './users.ts'

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))

export interface AuditSuite {
  /** `http://127.0.0.1:<port>`. */
  readonly base: string
  readonly root: string
  readonly smtpPort: number
  readonly sinkDir: string
  readonly smimeDir: string
  stop(): Promise<void>
}

/**
 * A smarthost that keeps what the outbound queue hands it, one `<n>.json` (envelope) and `<n>.eml` (message) per
 * delivery, so a test sees what a real recipient's server would.
 */
async function sink(dir: string): Promise<{ port: number; close(): Promise<void> }> {
  let count = 0
  const sockets = new Set<import('node:net').Socket>()
  const server: NetServer = listen((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    let buffer = ''
    let data: string[] | null = null
    let from = ''
    let rcpt: string[] = []
    socket.write('220 sink.test ESMTP\r\n')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      for (;;) {
        if (data !== null) {
          const end = buffer.indexOf('\r\n.\r\n')
          if (end < 0) return
          const raw = buffer.slice(0, end + 2).replace(/^\.(?=\.)/gm, '')
          buffer = buffer.slice(end + 5)
          data = null
          const n = ++count
          void Promise.all([
            writeFile(path.join(dir, `${n}.eml`), raw, 'latin1'),
            writeFile(path.join(dir, `${n}.json`), JSON.stringify({ from, rcpt })),
          ]).then(() => socket.write('250 2.0.0 queued\r\n'))
          continue
        }
        const eol = buffer.indexOf('\r\n')
        if (eol < 0) return
        const line = buffer.slice(0, eol)
        buffer = buffer.slice(eol + 2)
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 sink.test\r\n')
        else if (verb === 'MAIL') {
          from = /<([^>]*)>/.exec(line)?.[1] ?? ''
          rcpt = []
          socket.write('250 2.1.0 ok\r\n')
        } else if (verb === 'RCPT') {
          rcpt.push(/<([^>]*)>/.exec(line)?.[1] ?? '')
          socket.write('250 2.1.5 ok\r\n')
        } else if (verb === 'DATA') {
          data = []
          socket.write('354 go\r\n')
        } else if (verb === 'QUIT') {
          socket.end('221 bye\r\n')
          return
        } else socket.write('250 ok\r\n')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return {
    port,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/**
 * The suite as `npm run dev:suite` runs it, on OS-chosen ports in a temp dir, with this audit's accounts, a DKIM key
 * for the mail domain, a smarthost that records outbound mail, and S/MIME files (see fixtures.ts).
 */
export async function startAuditSuite(): Promise<AuditSuite> {
  const root = await mkdtemp(path.join(tmpdir(), 'audit-w8-masked-'))
  const sinkDir = path.join(root, 'sink')
  await mkdir(sinkDir)
  const smtpSink = await sink(sinkDir)
  let server: Server | undefined
  try {
    await cp(path.join(repo, 'examples/suite'), root, { recursive: true })
    await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
    const dir = path.join(root, 'config')
    for (const file of await readdir(dir)) {
      if (!file.endsWith('.ini')) continue
      const text = await readFile(path.join(dir, file), 'utf8')
      await writeFile(
        path.join(dir, file),
        text
          .replace(/^port=\d+$/gm, 'port=0')
          .replace(/=127\.0\.0\.1:\d+$/gm, '=127.0.0.1:0')
          .replaceAll('../../.work/suite/', `${root}/data/`),
      )
    }
    const accounts = ALL_USERS.map((name) => ({
      login: `${name}@${DOMAIN}`,
      password: PASSWORD,
      aliases: [aliasOf(name)],
    }))
    await writeFile(path.join(dir, 'accounts.json'), JSON.stringify({ domains: [DOMAIN], accounts }))
    await writeFile(path.join(dir, 'jmap.ini'), '[booking]\nper_ip=0\n')
    await writeFile(path.join(dir, 'log.ini'), '[main]\nlevel=warn\n')
    await writeFile(path.join(dir, 'webmail.ini'), '[smime]\nenabled=true\n')
    await writeFile(
      path.join(dir, 'store.ini'),
      `${await readFile(path.join(dir, 'store.ini'), 'utf8')}\n[sharing]\nmembership_ttl=0\n`,
    )
    await writeFile(
      path.join(dir, 'auth.ini'),
      `${await readFile(path.join(dir, 'auth.ini'), 'utf8')}\n[main]\nscrypt_cost=10\n`,
    )
    await writeFile(
      path.join(dir, 'outbound.ini'),
      `${await readFile(path.join(dir, 'outbound.ini'), 'utf8')}\n[relay]\nhost=127.0.0.1\nport=${smtpSink.port}\n`,
    )
    const dkim = path.join(root, 'data', 'dkim', DOMAIN)
    await mkdir(dkim, { recursive: true })
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    await writeFile(path.join(dkim, 'audit.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }))
    const smimeDir = path.join(root, 'smime')
    await buildSmimeFiles(smimeDir, { users: SMIME_USERS, readers: READERS, domain: DOMAIN })

    server = await createServer({ config: { dir } })
    await server.listen()
    const http = server.http
    if (http === null) throw new Error('no HTTP listener')
    const mx = server.listeners.find((l) => l.name === 'mx')
    if (mx === undefined) throw new Error('no mx listener')
    const running = server
    return {
      base: `http://127.0.0.1:${http.port}`,
      root,
      smtpPort: mx.port,
      sinkDir,
      smimeDir,
      stop: async () => {
        await running.close()
        await smtpSink.close()
        await rm(root, { recursive: true, force: true })
      },
    }
  } catch (err) {
    await server?.close()
    await smtpSink.close()
    await rm(root, { recursive: true, force: true })
    throw err
  }
}
