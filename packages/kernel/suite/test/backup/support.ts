import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createConfigLoader } from '@haraka/config/schema'
import { createLogger } from 'haraka/core'
import { createPackBlobStore } from '#blob-pack'
import type { BackupContributor } from 'haraka/backup'
import { createBackupContributors } from 'haraka/backup'
import { offlineContributors } from '../../src/backup/cli.ts'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { directoryServiceRef } from '#auth'
import { filesServiceRef } from '#files'
import { groupwareServiceRef } from '#groupware'
import { selfSignedCertificate } from '#onboard'
import { storeServiceRef, uidSet } from '#store'
import type { Server } from 'haraka'
import { type AccountId, dnsServiceRef, type PrincipalId, type TenantId } from 'haraka/core'
import { main } from 'haraka/extension'
import { createServer, suite } from 'haraka-suite'
import { card, event } from '../../../../../conformance/store/groupware-fixture.ts'
import { GW_ORIGIN } from '../../../../../conformance/store/groupware-kit.ts'
import { boxId, collect, input, message, readAll } from '../../../../../conformance/store/kit.ts'
import { zoneResolver } from '../../../../../conformance/outbound/fake-dns.ts'
import { quickstart } from '../../src/bundle/index.ts'

export const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

export function tmpdir(prefix: string): { path: string; remove(): void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { path: dir, remove: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

export interface Install {
  readonly root: string
  server: Server
  stop(): Promise<void>
}

/** A quickstart install (SQLite store, blob pack with small segments, retention archive) with its server listening. */
export async function install(parent: string, name: string, o: { blob?: 'pack' | 'fs' } = {}): Promise<Install> {
  const root = path.join(parent, name)
  await quickstart(
    {
      domain: 'example.test',
      dir: root,
      ports: 'ephemeral',
      listen: '127.0.0.1',
      ipv4: ['192.0.2.10'],
      password: 'admin-password-1',
      ...(o.blob ? { blob: o.blob } : {}),
    },
    {
      certificate: selfSignedCertificate,
      dns: zoneResolver({}),
      out: () => undefined,
      buildUi: async () => ({ built: [], notices: [] }),
    },
  )
  const config = path.join(root, 'config')
  const store = path.join(config, 'store.ini')
  fs.writeFileSync(store, fs.readFileSync(store, 'utf8').replace('[pack]\n', '[pack]\nsegment_size=64KiB\n'))
  fs.writeFileSync(
    path.join(config, 'retention.ini'),
    `[main]\nenabled=true\n[archive]\ndir=${path.join(root, 'archive')}\n`,
  )
  return start(root)
}

/** The server of an install, with http.ini naming the port it got. */
export async function start(root: string): Promise<Install> {
  const config = path.join(root, 'config')
  const server = await createServer({
    config: { dir: config, watch: false },
    log: { sinks: [{ format: 'json', write: () => undefined }] },
    services: [{ ref: dnsServiceRef, impl: zoneResolver({}) }],
  })
  await server.listen()
  const httpIni = path.join(config, 'http.ini')
  fs.writeFileSync(httpIni, fs.readFileSync(httpIni, 'utf8').replace(/^port=\d+$/m, `port=${server.http?.port}`))
  const self: Install = { root, server, stop: () => self.server.close() }
  return self
}

export async function cli(args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const code = await main(
    args,
    { out: (t) => void out.push(t), err: (t) => void err.push(t), fetch: (...a) => fetch(...a) },
    [suite],
  )
  return { code, out: out.join(''), err: err.join('') }
}

const FILE_ORIGIN = { protocol: 'system', principal: null, session: null } as const
const MAIL_ORIGIN = { protocol: 'admin', session: null } as const

/** What the accounts hold, as digests of bytes read back through the services, and the flags and settings as text. */
export type Snapshot = Record<string, string>

const LABELS_ENTRY = '/private/vendor/haraka/jmap/webmailsettings/singleton'
const labelSettings = (name: string) =>
  JSON.stringify({
    id: 'singleton',
    labels: { [name]: { name: `Label of ${name}`, color: 'teal', icon: 'tag' } },
    createdAt: 1,
    updatedAt: 1,
    at: 1,
  })

/** Accounts `alice` and `bob` with mail (one message 150 KiB), a calendar event, a contact and files. */
export async function populate(server: Server): Promise<void> {
  const admin = server.services.get(directoryServiceRef).admin
  for (const name of ['alice', 'bob']) {
    await admin?.upsertPrincipal({
      kind: 'individual',
      name: `${name}@example.test`,
      tenant: null as TenantId | null,
      account: name as AccountId,
      emails: [`${name}@example.test`],
      disabled: false,
    })
    const account = name as AccountId
    await server.services.get(storeServiceRef).ensureAccount(account)
    const mail = await server.services.get(storeServiceRef).open(account)
    const inbox = await boxId(mail, 'INBOX')
    const big = Buffer.alloc(150 * 1024)
    for (let i = 0; i < big.length; i++) big[i] = 97 + ((i * 7 + name.length) % 26)
    const bodies = ['first', 'second', big.toString('latin1')]
    for (const [i, body] of bodies.entries())
      await mail.append(inbox, [await input(mail, message(`${name}-${i}`, {}, `${body}\r\n`))], MAIL_ORIGIN)
    // a label: its definition in the webmail settings (account metadata) and its keyword on a message
    await mail.setMetadata(null, [{ name: LABELS_ENTRY, value: Buffer.from(labelSettings(name)) }])
    await mail.store(inbox, uidSet([1]), { op: 'add', flags: [`$label.${name}`] }, null, MAIL_ORIGIN)
    await mail.close()
    const gw = await server.services.get(groupwareServiceRef).open(account)
    const book = await gw.collectionByName('addressbook', 'default')
    const c = card({ fn: `Contact of ${name}`, uid: `${name}-1` })
    await gw.put(book?.id as never, 'c.vcf', c.bytes, c.parsed, {
      precondition: { type: 'none' },
      contentType: 'text/vcard; charset=utf-8',
      origin: GW_ORIGIN,
    })
    const [calendar] = await gw.collections('calendar')
    const e = event({
      uid: `${name}-ev`,
      summary: `Meeting of ${name}`,
      start: Date.UTC(2026, 0, 5, 10),
      end: Date.UTC(2026, 0, 5, 11),
    })
    await gw.put(calendar?.id as never, 'e.ics', e.bytes, e.parsed, {
      precondition: { type: 'none' },
      contentType: 'text/calendar; charset=utf-8',
      origin: GW_ORIGIN,
    })
    const files = await server.services.get(filesServiceRef).open(account)
    const top = await files.root()
    await files.put({ parent: top.id, name: 'notes.txt' }, new Blob([`notes of ${name}`]).stream(), {
      origin: FILE_ORIGIN,
    })
    await files.put({ parent: top.id, name: 'blob.bin' }, new Blob([big]).stream(), { origin: FILE_ORIGIN })
  }
}

export async function snapshot(server: Server): Promise<Snapshot> {
  const out: Snapshot = {}
  for (const name of ['alice', 'bob']) {
    const account = name as AccountId
    const mail = await server.services.get(storeServiceRef).open(account)
    for (const mb of await mail.mailboxes()) {
      const metas = await collect(
        mail.fetchMeta(mb.id, { ranges: [[1, 0xffffffff]] } as never, ['blob', 'size', 'flags'], {}),
      )
      for (const m of metas) {
        const bytes = await readAll(await mail.openPart({ blob: m.blob as never, start: 0, end: m.size as number }))
        out[`${name} mail ${mb.name} ${m.uid}`] = sha(bytes)
        out[`${name} flags ${mb.name} ${m.uid}`] = (m.flags as string[]).join(' ')
      }
    }
    for (const e of await mail.getMetadata(null, [LABELS_ENTRY], { depth: 0 }))
      out[`${name} settings ${e.name}`] = Buffer.from(e.value as Uint8Array).toString('utf8')
    await mail.close()
    const gw = await server.services.get(groupwareServiceRef).open(account)
    for (const kind of ['calendar', 'addressbook'] as const)
      for (const col of await gw.collections(kind))
        for (const page of await collect(gw.get(col.id, null, { data: true })))
          out[`${name} ${kind} ${col.name}/${page.name}`] = sha(page.data as Uint8Array)
    const files = await server.services.get(filesServiceRef).open(account)
    const top = await files.root()
    for (const file of ['notes.txt', 'blob.bin']) {
      const node = await files.child(top.id, file)
      if (node) out[`${name} file ${file}`] = sha(await readAll((await files.read(node.id)).stream))
    }
  }
  return out
}

export const principalOf = (id: string) => id as PrincipalId

const quiet = createLogger({ sinks: [], level: 'emerg' }, { scope: 'config' })

export interface Light {
  readonly root: string
  readonly config: ReturnType<typeof createConfigLoader>
  readonly log: typeof quiet
  readonly dataDir: string
  contributors(extra?: readonly BackupContributor[]): Promise<readonly BackupContributor[]>
}

/**
 * An install on disk without a server: SQLite databases (the directory, an account), a blob pack of several
 * segments written through the real pack store, the key files, a queue file and the config.
 */
export async function light(parent: string, name: string, o: { ini?: string; segments?: number } = {}): Promise<Light> {
  const root = path.join(parent, name)
  const data = path.join(root, 'data')
  fs.mkdirSync(path.join(root, 'config'), { recursive: true })
  fs.mkdirSync(path.join(data, 'accounts', 'ab'), { recursive: true })
  fs.mkdirSync(path.join(root, 'queue'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'config', 'store.ini'),
    o.ini ??
      `[main]\ndriver=sqlite\nblob=pack\n[sqlite]\ndir=${data}/accounts\n[pack]\ndir=${data}/blobs-pack\nsegment_size=64KiB\n[search]\ndir=${data}/search\n`,
  )
  fs.writeFileSync(path.join(root, 'config', 'services'), 'store\n')
  fs.writeFileSync(path.join(root, 'config', 'secret.key'), 'hush')
  fs.writeFileSync(path.join(data, 'booking.key'), 'booking-secret')
  fs.mkdirSync(path.join(data, 'search'))
  fs.writeFileSync(path.join(data, 'search', 'index'), 'rebuilt, not backed up')
  fs.writeFileSync(path.join(root, 'queue', 'q1'), 'queued message')
  for (const file of ['directory.sqlite', 'accounts/ab/616c696365.sqlite']) {
    const db = new DatabaseSync(path.join(data, file))
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(x); INSERT INTO t VALUES (1), (2), (3)')
    db.close()
  }
  const pack = await createPackBlobStore({ dir: path.join(data, 'blobs-pack'), segmentBytes: 64 * 1024 })
  for (let i = 0; i < (o.segments ?? 200); i++) {
    const w = pack.writer()
    await w.write(Buffer.alloc(1000, i % 251))
    await w.commit()
  }
  await pack.close()
  const config = createConfigLoader({ kind: 'directory', dir: path.join(root, 'config'), watch: false }, quiet)
  return {
    root,
    config,
    log: quiet,
    dataDir: data,
    async contributors(extra = []) {
      const all = createBackupContributors()
      for (const c of [...(await offlineContributors(root, config, quiet)).contributors, ...extra]) all.add(c)
      return all.list()
    },
  }
}

/** Every file below `dir`, relative, with its content digest: what a restore must give back. */
export function tree(dir: string, skip: (rel: string) => boolean = () => false): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (at: string) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, e.name)
      const rel = path.relative(dir, full)
      if (skip(rel)) continue
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) out[rel] = sha(fs.readFileSync(full))
    }
  }
  walk(dir)
  return out
}

const PAGE = 4096

/** A database with a table and an index over 3000 rows, in the rollback-journal mode, replacing `file`. */
export function bigDatabase(file: string): void {
  fs.rmSync(file, { force: true })
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE t(x INTEGER PRIMARY KEY, y TEXT); CREATE INDEX t_y ON t(y); BEGIN')
  const insert = db.prepare('INSERT INTO t(y) VALUES (?)')
  for (let i = 0; i < 3000; i++) insert.run(`value-${i}-${'z'.repeat(30)}`)
  db.exec('COMMIT')
  db.close()
}

/**
 * Overwrites eight payload bytes in page 5 of a `bigDatabase`: the file still opens and `PRAGMA integrity_check` answers
 * with problems ("row N missing from index t_y") instead of failing.
 */
export function damageDatabase(file: string): void {
  const fd = fs.openSync(file, 'r+')
  fs.writeSync(fd, Buffer.alloc(8, 0x51), 0, 8, 4 * PAGE + 2400)
  fs.closeSync(fd)
  const db = new DatabaseSync(file)
  try {
    const rows = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[]
    if (rows.length === 0 || rows[0]?.integrity_check === 'ok')
      throw new Error('the damage is not reported by integrity_check')
  } finally {
    db.close()
  }
}
