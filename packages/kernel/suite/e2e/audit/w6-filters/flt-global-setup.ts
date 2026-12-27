import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as http } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { memoryQueue } from '../../../../../../conformance/outbound/memory-queue.ts'

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))

/**
 * The suite with delivery for the filter audit: store, auth, smtp, deliver (with Sieve), JMAP and the webmail from a
 * copy of examples/suite, every listener on an OS-chosen port. Mail the filters send on (forwards, vacation replies,
 * bounces) lands in an in-memory queue that a second listener shows as JSON (`AUDIT_QUEUE_URL`). The SMTP port reaches
 * the specs through `FILTERS_SMTP_PORT`.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const root = await mkdtemp(path.join(tmpdir(), 'haraka-v4-audit-w6-filters-'))
  try {
    return await start(root)
  } catch (err) {
    await rm(root, { recursive: true, force: true })
    throw err
  }
}

async function start(root: string): Promise<() => Promise<void>> {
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
  await conf('deliver.ini', '[main]\nconcurrency=2\n')
  await conf('plugins', '')
  await conf(
    'store.ini',
    `[main]\ndriver=sqlite\nblob=fs\n\n[processes]\ncount=0\n\n[sqlite]\ndir=${root}/data/accounts\n\n[fs]\ndir=${root}/data/blobs\n`,
  )
  await conf('log.ini', '[main]\nlevel=warn\n')
  const queue = memoryQueue()
  const server: Server = await createServer({ config: { dir: path.join(root, 'config') }, queue })
  await server.listen()
  const web = server.http
  if (web === null) throw new Error('no HTTP listener')
  const observer = http(async (_req, res) => {
    const { items } = await queue.list({}, { limit: 1000 })
    const out = []
    for (const item of items) {
      const body = await new Response(await queue.body(item.id)).text()
      out.push({ from: item.mailFrom, rcpts: item.rcpts.map((r) => r.address), body })
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(out))
  })
  await new Promise<void>((resolve) => observer.listen(0, '127.0.0.1', resolve))
  const address = observer.address()
  process.env.AUDIT_QUEUE_URL = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}`
  process.env.FILTERS_SUITE_URL = `http://127.0.0.1:${web.port}`
  process.env.FILTERS_SMTP_PORT = String(server.listeners.find((l) => l.name === 'mx')?.port)
  return async () => {
    observer.close()
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}
