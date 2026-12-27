import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { memoryQueue } from '../../../../../../conformance/outbound/memory-queue.ts'

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))

export interface MailSuite {
  readonly base: string
  readonly smtpPort: number
  /** A page that lists what the suite queued for outbound delivery: `[{ from, to, raw }]`. */
  readonly queueUrl: string
  stop(): Promise<void>
}

/**
 * The suite with SMTP in, Sieve delivery, JMAP and the webmail, and an outbound queue nobody delivers from: what a
 * test sends to an outside address, or what a vacation reply sends back, stays there to be read. The webmail sends at
 * once (`undo_send=0`). `unverified`: deliver.ini `[vacation] unverified`; unset, vacation answers verified senders only.
 */
export async function startMailSuite(unverified?: 'send' | 'drop'): Promise<MailSuite> {
  const root = await mkdtemp(path.join(tmpdir(), 'haraka-v4-w2-read-mail-'))
  try {
    return await start(root, unverified)
  } catch (err) {
    await rm(root, { recursive: true, force: true })
    throw err
  }
}

async function start(root: string, unverified: 'send' | 'drop' | undefined): Promise<MailSuite> {
  await cp(path.join(repo, 'examples/suite'), root, { recursive: true })
  await symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'))
  const conf = (f: string, text: string) => writeFile(path.join(root, 'config', f), text)
  await rm(path.join(root, 'config', 'jmap.ini'), { force: true })
  await conf('services', 'store\nauth\nsmtp\ndeliver\njmap\nwebmail\n')
  await conf(
    'auth.ini',
    `[main]\nscrypt_cost=10\nplaintext_without_tls=true\n\n[directory]\npath=${root}/data/directory.sqlite\n\n[bootstrap]\naccounts=${root}/config/accounts.json\n`,
  )
  await conf('http.ini', '[main]\nhost=127.0.0.1\nport=0\n')
  await conf('smtp.ini', '[main]\nnodes=0\n\n[listener:mx]\nhost=127.0.0.1\nport=0\ntls=none\n')
  await conf('deliver.ini', `[main]\nconcurrency=2\n${unverified ? `\n[vacation]\nunverified=${unverified}\n` : ''}`)
  await conf('plugins', '')
  await conf(
    'store.ini',
    `[main]\ndriver=sqlite\nblob=fs\n\n[processes]\ncount=0\n\n[sqlite]\ndir=${root}/data/accounts\n\n[fs]\ndir=${root}/data/blobs\n`,
  )
  await conf('log.ini', '[main]\nlevel=warn\n')
  await conf('webmail.ini', '[main]\nundo_send=0\n')
  const queue = memoryQueue()
  const server: Server = await createServer({ config: { dir: path.join(root, 'config') }, queue })
  await server.listen()
  const httpPort = server.http?.port
  if (httpPort === undefined) throw new Error('no HTTP listener')
  const smtpPort = server.listeners.find((l) => l.name === 'mx')?.port
  if (smtpPort === undefined) throw new Error('no SMTP listener')
  const peek = http.createServer(async (_req, res) => {
    const { items } = await queue.list({}, { limit: 200 })
    const out = []
    for (const item of items) {
      const stream = await queue.body(item.id)
      out.push({
        from: item.mailFrom.address,
        to: item.rcpts.map((r) => r.address.address),
        raw: await new Response(stream).text(),
      })
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(out))
  })
  await new Promise<void>((resolve) => peek.listen(0, '127.0.0.1', resolve))
  const peekPort = (peek.address() as { port: number }).port
  return {
    base: `http://127.0.0.1:${httpPort}`,
    smtpPort,
    queueUrl: `http://127.0.0.1:${peekPort}/`,
    stop: async () => {
      peek.close()
      await server.close()
      await rm(root, { recursive: true, force: true })
    },
  }
}
