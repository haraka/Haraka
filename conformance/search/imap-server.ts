import fs from 'node:fs'
import type net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { createFsBlobStore } from 'haraka/blob-fs'
import type { AccountId } from 'haraka/core'
import { createImapHandler } from '#suite/imap/index'
import { messageIndexer } from '@haraka/message-index'
import { createFts5SearchIndex, startFts5Process } from '#suite/search-fts5/index'
import { createInProcessNotifier, createStoreService, type SearchIndex } from 'haraka-suite/store'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import { createWireDriver } from 'haraka/wire'
import { driverOptions, fixtureSasl } from '../../packages/kernel/suite/test/imap/support/fixtures.ts'
import type { Writer } from '../../tools/lib/process.ts'
import { startLmtp } from '../imap/lmtp.ts'
import { whileBusy } from '../imap/server.ts'
import { textLogger } from '../smtp/log.ts'

/** The search indexes the server under test can run with; `none` is the store's own scan. */
export function searchIndexFor(name: string, dir: string): SearchIndex | undefined {
  switch (name) {
    case 'none':
      return undefined
    case 'fts5':
      return createFts5SearchIndex({ dir })
    case 'fts5-process':
      return startFts5Process({ dir })
    default:
      throw new Error(`unknown search index ${name}`)
  }
}

/**
 * conformance/imap/server.ts with a SearchIndex: the IMAP session over store-sqlite + blob-fs, indexing in the
 * background, for imaptest's search groups. Prints `{"ready":true,"imapPort":…,"lmtpPort":…}`.
 *
 * usage: node conformance/search/imap-server.ts --search fts5-process --data dir [--port 0] [--lmtp-port 0]
 */
export async function main(argv: string[], out: Writer = process.stdout): Promise<() => Promise<void>> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: '0' },
      'lmtp-port': { type: 'string', default: '0' },
      search: { type: 'string', default: 'fts5-process' },
      data: { type: 'string' },
      users: { type: 'string', default: 'imaptest:pass' },
    },
  })
  const users = Object.fromEntries(values.users.split(',').map((u) => u.split(':') as [string, string]))
  const dir = values.data ?? fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-search-imap-'))
  const log = textLogger(() => {}, { scope: 'boot', origin: 'imap' }, 'warn')
  const driver = createSqliteDriver({ dir: path.join(dir, 'meta') })
  const blobs = await createFsBlobStore({ dir: path.join(dir, 'blobs') })
  const search = searchIndexFor(values.search, path.join(dir, 'search'))
  const store = createStoreService({
    driver,
    blobs,
    notifier: createInProcessNotifier(),
    indexer: messageIndexer,
    ...(search ? { search } : {}),
  })
  for (const name of Object.keys(users)) await store.ensureAccount(name as AccountId)
  const handler = createImapHandler({
    store,
    sasl: fixtureSasl(users, { plaintext: true }),
    settings: { loginRequiresTls: false },
  })
  const port = Number(values.port)
  const listener = await whileBusy(() =>
    createWireDriver().listen(
      {
        options: driverOptions(port, {
          listener: { name: 'imap' as never, protocol: 'imap', host: '0.0.0.0', port, implicitTls: false },
        }),
        handler,
        reusePort: false,
        backlog: 511,
      },
      log,
    ),
  )
  const lmtp = await startLmtp(
    Number(values['lmtp-port']),
    store,
    (rcpt) => {
      const local = rcpt.split('@')[0] ?? ''
      return Object.hasOwn(users, local) ? (local as AccountId) : null
    },
    log,
  )
  const ready = { ready: true, imapPort: listener.info.port, lmtpPort: (lmtp.address() as net.AddressInfo).port }
  out.write(`${JSON.stringify(ready)}\n`)
  return async () => {
    await listener.drain(100)
    await new Promise((r) => lmtp.close(r))
    await store.close()
    await search?.close()
    await driver.close()
    if (!values.data) fs.rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) await main(process.argv.slice(2))
