import fs from 'node:fs'
import type net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { AccountId } from 'haraka/core'
import { createFsBlobStore } from 'haraka/blob-fs'
import { createImapHandler } from '#suite/imap/index'
import { messageIndexer } from '@haraka/message-index'
import {
  type BlobStore,
  createInProcessNotifier,
  createMemoryBlobStore,
  createMemoryDriver,
  createStoreService,
  type MailStoreDriver,
} from 'haraka-suite/store'
import { createFts5SearchIndex, startFts5Process } from '#suite/search-fts5/index'
import { createSqliteDriver } from '#suite/store-sqlite/index'
import { createWireDriver } from 'haraka/wire'
import { fixtureSasl, driverOptions } from '../../packages/kernel/suite/test/imap/support/fixtures.ts'
import { textLogger } from '../smtp/log.ts'
import { startLmtp } from './lmtp.ts'
import type { Writer } from '../../tools/lib/process.ts'

/**
 * Retries a listen while the port is taken: test runs on the shared machine borrow ports from every range for a
 * moment, and one EADDRINUSE would end a 300-iteration crash loop.
 */
export async function whileBusy<T>(listen: () => Promise<T>, tries = 50, delayMs = 100): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await listen()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt >= tries) throw err
      await new Promise((r) => setTimeout(r, delayMs))
    }
  }
}

/**
 * The IMAP server under test for imaptest, the Dovecot replay, the crash loop and the model test: the real session
 * and handler over store-sqlite + blob-fs (or the in-memory drivers), with a fixture SASL and a minimal LMTP.
 * Prints `{"ready":true,"imapPort":…,"lmtpPort":…}`.
 *
 * usage: node conformance/imap/server.ts --port 23143 --lmtp-port 23024 --store sqlite --data dir
 *   --users imaptest:pass,alice:a [--log file] [--level debug|info|warn]
 * Port 0 picks a free port; the ready line has the bound ones.
 */
export async function main(argv: string[], out: Writer = process.stdout): Promise<() => Promise<void>> {
  const { values } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string', default: '23143' },
      'lmtp-port': { type: 'string', default: '23024' },
      store: { type: 'string', default: 'sqlite' },
      data: { type: 'string' },
      users: { type: 'string', default: 'imaptest:pass,alice:a,diffa:pass,diffb:pass' },
      log: { type: 'string' },
      level: { type: 'string', default: 'info' },
      /** `none`, `fts5` (its own process) or `fts5-inline`: the SearchIndex for BODY/TEXT/HEADER (08 §6.3). */
      search: { type: 'string', default: 'none' },
    },
  })
  const users = Object.fromEntries(
    values.users.split(',').map((u) => {
      const [name = '', pass = ''] = u.split(':')
      return [name, pass]
    }),
  )
  const logFile = values.log ? fs.createWriteStream(values.log, { flags: 'a' }) : null
  const log = textLogger((line) => logFile?.write(line), { scope: 'boot', origin: 'imap' }, values.level as 'info')
  let driver: MailStoreDriver
  let blobs: BlobStore
  let scratch: string | null = null
  if (values.store === 'memory') {
    driver = createMemoryDriver()
    blobs = createMemoryBlobStore()
  } else {
    // a data dir made here is removed by close (packages/AGENTS.md)
    if (!values.data) scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-imap-scratch-'))
    const dir = values.data ?? (scratch as string)
    driver = createSqliteDriver({ dir: path.join(dir, 'meta') })
    blobs = await createFsBlobStore({ dir: path.join(dir, 'blobs') })
  }
  if (values.search !== 'none' && !scratch && !values.data)
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-imap-scratch-'))
  const searchDir = () => path.join(values.data ?? (scratch as string), 'search')
  const search =
    values.search === 'none'
      ? null
      : values.search === 'fts5'
        ? startFts5Process({ dir: searchDir() })
        : createFts5SearchIndex({ dir: searchDir() })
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
    settings: { loginRequiresTls: false, urlauth: true },
  })
  const listener = await whileBusy(() =>
    createWireDriver().listen(
      {
        options: driverOptions(Number(values.port), {
          listener: {
            name: 'imap' as never,
            protocol: 'imap',
            host: '0.0.0.0',
            port: Number(values.port),
            implicitTls: false,
          },
        }),
        handler,
        reusePort: false,
        backlog: 511,
      },
      log,
    ),
  )
  const lmtp = await whileBusy(() =>
    startLmtp(
      Number(values['lmtp-port']),
      store,
      (rcpt) => {
        const local = rcpt.split('@')[0] ?? ''
        return Object.hasOwn(users, local) ? (local as AccountId) : null
      },
      log,
    ),
  )
  const ready = { ready: true, imapPort: listener.info.port, lmtpPort: (lmtp.address() as net.AddressInfo).port }
  if (process.send) process.send(ready)
  out.write(`${JSON.stringify(ready)}\n`)
  return async () => {
    await listener.drain(100)
    await new Promise((r) => lmtp.close(r))
    await store.close()
    await driver.close()
    await search?.close()
    logFile?.end()
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) await main(process.argv.slice(2))
