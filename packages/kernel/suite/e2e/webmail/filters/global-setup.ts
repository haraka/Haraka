import { cp, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { memoryQueue } from '../../../../../../conformance/outbound/memory-queue.ts'

const repo = fileURLToPath(new URL('../../../../../../', import.meta.url))

/**
 * The suite with delivery: store, auth, smtp, deliver (with Sieve), JMAP and the webmail from a copy of
 * examples/suite, every listener on an OS-chosen port. The SMTP port reaches the spec through the environment.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  const root = await mkdtemp(path.join(tmpdir(), 'haraka-v4-s-sieve-filters-'))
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
  await conf('services', 'store\n@haraka/auth\nsmtp\ndeliver\n@haraka/jmap\n@haraka/webmail\n')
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
  const server: Server = await createServer({ config: { dir: path.join(root, 'config') }, queue: memoryQueue() })
  await server.listen()
  const http = server.http
  if (http === null) throw new Error('no HTTP listener')
  process.env.FILTERS_SUITE_URL = `http://127.0.0.1:${http.port}`
  process.env.FILTERS_SMTP_PORT = String(server.listeners.find((l) => l.name === 'mx')?.port)
  return async () => {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
}
