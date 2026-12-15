import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, PrincipalId } from 'haraka/core'
import type { AccountStore, MailView } from '#store'
import { expandMatrix, type MatrixCase } from '../../../../../conformance/sharing/matrix.ts'
import type { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { dropSchema, freshSchema, lazyPostgres } from '../../../../../conformance/store/postgres.ts'
import {
  acceptable,
  appendVia,
  flagsOf,
  MESSAGE,
  quoted,
  type SharingServer,
  startSharingServer,
  type Who,
  wire,
} from './support/sharing.ts'

/**
 * The IMAP rows of the enforcement matrix (docs/reference/sharing.md §6), every case of `expandMatrix`, end to end:
 * a composed server (createServer: store + IMAP + directory), the owner's objects set up through the sharing service,
 * the actor's operation over an IMAP connection, effects read back from the store.
 */

interface Env {
  readonly s: SharingServer
  readonly c: RawImap
  readonly who: Who
  readonly principal: PrincipalId
  readonly isOwner: boolean
  readonly account: AccountId
  readonly owner: MailView
  readonly mailbox: MailboxId
  /** The message under test; a revoked case's second try uses a second one (the first may be gone). */
  uid: number
  readonly spare: number
  /** The case's mailbox as the actor names it on the wire. */
  readonly name: string
  readonly n: number
  selected: boolean
  /** The results the matrix accepts for this run of the operation. */
  accepts: readonly string[]
}

interface Op {
  /** The operation runs in selected state (a revoked actor still selected gets NOPERM). */
  readonly selects?: boolean
  run(x: Env): Promise<string>
}

const q = quoted
const OTHER = 'Other Users'

const sel = async (x: Env, verb = 'SELECT'): Promise<string> => {
  if (x.selected) return 'allowed'
  const r = wire(await x.c.run(`${verb} ${q(x.name)}`))
  x.selected = r === 'allowed'
  return r
}

const reselect = (x: Env, verb: string) => {
  x.selected = false
  return sel(x, verb)
}

/** The actor's own view of the owner's account, for effects: per-user \Seen is the actor's. */
const oracle = async (x: Env): Promise<AccountStore> =>
  x.isOwner ? x.s.store.open(x.account) : x.s.store.open(x.account, undefined, { perUser: x.principal })

const hasFlag = async (x: Env, flag: string, uid = x.uid) => {
  const view = await oracle(x)
  try {
    return (await flagsOf(view as MailView, x.mailbox, uid)).includes(flag)
  } finally {
    await view.close()
  }
}

const command = (cmd: (x: Env) => string): Op => ({ run: async (x) => wire(await x.c.run(cmd(x))) })

const selected = (cmd: (x: Env) => string): Op => ({
  selects: true,
  async run(x) {
    const s = await sel(x)
    return s === 'allowed' ? wire(await x.c.run(cmd(x))) : s
  },
})

const appendKeeps = (flag: string): Op => ({
  async run(x) {
    const r = await x.c.run(`APPEND ${q(x.name)} (${flag})`, MESSAGE(`${x.n}-${flag}`))
    const result = wire(r)
    if (result !== 'allowed') return result
    const uid = Number(/APPENDUID \d+ (\d+)/.exec(r.at(-1) as string)?.[1])
    return (await hasFlag(x, flag, uid)) ? 'allowed' : `${flag} not stored, OK`
  },
})

const listed = async (x: Env, cmd: string) =>
  (await x.c.run(cmd)).some((l) => l.startsWith('* LIST') && (l.endsWith(` ${q(x.name)}`) || l.endsWith(` ${x.name}`)))

const OPS: Readonly<Record<string, Op>> = {
  'imap.list': { run: async (x) => ((await listed(x, 'LIST "" "*"')) ? 'allowed' : 'not listed') },
  'imap.lsub': {
    async run(x) {
      await x.c.run(`SUBSCRIBE ${q(x.name)}`)
      return (await listed(x, 'LIST (SUBSCRIBED) "" "*"')) ? 'allowed' : 'not listed'
    },
  },
  'imap.subscribe': command((x) => `SUBSCRIBE ${q(x.name)}`),
  'imap.status': command((x) => `STATUS ${q(x.name)} (MESSAGES UNSEEN)`),
  'imap.select': { selects: true, run: (x) => reselect(x, 'SELECT') },
  'imap.examine': { selects: true, run: (x) => reselect(x, 'EXAMINE') },
  'imap.select.read-write': {
    selects: true,
    async run(x) {
      const last = (await x.c.run(`SELECT ${q(x.name)}`)).at(-1) as string
      if (/ OK \[READ-WRITE\]/.test(last)) return 'allowed'
      if (/ OK \[READ-ONLY\]/.test(last)) return '[READ-ONLY]'
      return wire([last])
    },
  },
  'imap.fetch.seen': {
    selects: true,
    async run(x) {
      const s = await sel(x)
      if (s !== 'allowed') return s
      const r = wire(await x.c.run('UID FETCH 1 BODY[]'.replace('1', String(x.uid))))
      if (r !== 'allowed') return r
      return (await hasFlag(x, '\\Seen')) ? 'allowed' : '\\Seen not set, OK'
    },
  },
  'imap.store.seen': selected((x) => `UID STORE ${x.uid} +FLAGS (\\Seen)`),
  'imap.store.deleted': selected((x) => `UID STORE ${x.uid} +FLAGS (\\Deleted)`),
  'imap.store.keyword': selected((x) => `UID STORE ${x.uid} +FLAGS (\\Flagged $Label)`),
  'imap.store.mixed': {
    selects: true,
    async run(x) {
      const s = await sel(x)
      if (s !== 'allowed') return s
      const r = wire(await x.c.run(`UID STORE ${x.uid} +FLAGS (\\Seen \\Flagged)`))
      if (r !== 'allowed') return r
      return (await hasFlag(x, '\\Flagged')) ? 'allowed' : '\\Flagged not stored, OK'
    },
  },
  'imap.append': { run: async (x) => wire(await x.c.run(`APPEND ${q(x.name)}`, MESSAGE(`${x.n}-a`))) },
  'imap.append.seen': appendKeeps('\\Seen'),
  'imap.append.deleted': appendKeeps('\\Deleted'),
  'imap.append.keyword': appendKeeps('$Label'),
  'imap.copy.into': {
    async run(x) {
      await x.c.run('APPEND INBOX', MESSAGE(`${x.n}-own`))
      await x.c.run('SELECT INBOX')
      return wire(await x.c.run(`UID COPY 1:* ${q(x.name)}`))
    },
  },
  'imap.copy.from': selected((x) => `UID COPY ${x.uid} INBOX`),
  'imap.move.from': selected((x) => `UID MOVE ${x.uid} INBOX`),
  'imap.expunge': selected(() => 'EXPUNGE'),
  'imap.close': {
    selects: true,
    async run(x) {
      const s = await sel(x)
      if (s !== 'allowed') return s
      const r = wire(await x.c.run('CLOSE'))
      x.selected = false
      if (r !== 'allowed') return r
      const owner = await x.s.store.open(x.account)
      try {
        const deleted = await owner.search(x.mailbox, { key: 'flag', flag: '\\Deleted', present: true })
        return deleted.ranges.length === 0 ? 'allowed' : 'nothing expunged, OK'
      } finally {
        await owner.close()
      }
    },
  },
  'imap.create.child': command((x) => `CREATE ${q(`${x.name}/Child`)}`),
  'imap.delete': command((x) => `DELETE ${q(x.name)}`),
  'imap.rename': command((x) => `RENAME ${q(x.name)} ${q(`${x.name}2`)}`),
  'imap.myrights': command((x) => `MYRIGHTS ${q(x.name)}`),
  'imap.getacl': command((x) => `GETACL ${q(x.name)}`),
  'imap.listrights': command((x) => `LISTRIGHTS ${q(x.name)} carol`),
  'imap.setacl': command((x) => `SETACL ${q(x.name)} carol lr`),
  'imap.setacl.beyond': command((x) => `SETACL ${q(x.name)} carol lrw`),
  'imap.deleteacl': command((x) => `DELETEACL ${q(x.name)} carol`),
  'imap.metadata.get': command((x) => `GETMETADATA ${q(x.name)} /shared/comment`),
  'imap.metadata.set': command((x) => `SETMETADATA ${q(x.name)} (/private/comment "x")`),
  'imap.notify': {
    selects: true,
    async run(x) {
      if ((await sel(x)) !== 'allowed') return 'no update'
      const before = (await x.owner.status(x.mailbox)).messages
      x.c.drain()
      x.c.socket.write('I IDLE\r\n')
      assert.match((await x.c.waitLine(10_000)) ?? '', /^\+ /)
      await appendVia(x.owner, x.mailbox, MESSAGE(`${x.n}-idle-${before}`))
      // an expected update may take seconds on a loaded host (Postgres: NOTIFY, then reads); an unexpected one is
      // looked for during one quiet second
      const until = performance.now() + (x.accepts.includes('allowed') ? 10_000 : 1000)
      let seen = false
      for (let left = until - performance.now(); !seen && left > 0; left = until - performance.now()) {
        const line = await x.c.waitLine(left)
        if (line === null) break
        seen = /^\* \d+ EXISTS$/.test(line)
      }
      x.c.socket.write('DONE\r\n')
      for (let line = await x.c.waitLine(10_000); line !== null && !line.startsWith('I '); )
        line = await x.c.waitLine(10_000)
      return seen ? 'allowed' : 'no update'
    },
  },
  'imap.quotaroot': command((x) => `GETQUOTAROOT ${q(x.name)}`),
  'imap.create.top': command((x) => `CREATE ${q(x.name)}`),
}

let serial = 0

/** Runs one case like conformance/sharing's `runCase`, over IMAP; the result in the matrix's words. */
async function runCase(s: SharingServer, c: MatrixCase, op: Op): Promise<string> {
  const template = c.row.kind === 'account'
  const ownerWho: Who = template ? 'erin' : 'alice'
  const who: Who = c.actor === 'owner' ? ownerWho : c.actor === 'other-tenant' ? 'dave' : 'bob'
  const grantee =
    c.actor === 'owner' || c.actor === 'none'
      ? null
      : c.actor === 'group'
        ? ('team' as PrincipalId)
        : c.actor === 'anyone' || c.actor === 'other-tenant'
          ? 'anyone'
          : ('bob' as PrincipalId)
  const n = ++serial
  const ownerActor = await s.actor(ownerWho)
  const account = ownerWho as string as AccountId
  const owner = await s.sharing.openMail(ownerActor, account)
  const renames = c.row.id === 'imap.rename'
  const local = template ? `New-${n}` : renames ? `case-${n}/box` : `case-${n}`
  let mailbox = '' as MailboxId
  let uid = 0
  let spare = 0
  if (!template) {
    mailbox = (await owner.createMailbox(local, {}, { protocol: 'imap', session: null })).id
    uid = (
      await appendVia(
        owner,
        mailbox,
        MESSAGE(n),
        ['\\Deleted'].filter(() => /expunge|close/.test(c.row.id)),
      )
    ).uids[0] as number
    await owner.setMetadata(mailbox, [{ name: '/shared/comment', value: new TextEncoder().encode('c') }])
    spare = (await appendVia(owner, mailbox, MESSAGE(`${n}-spare`))).uids[0] as number
    if (c.row.id === 'imap.deleteacl') await owner.setAcl(mailbox, { identifier: 'carol', rights: 'lr' })
    const parent = (await owner.mailboxes()).find((m) => m.name === `case-${n}`)
    if (renames && grantee && parent) await owner.setAcl(parent.id, { identifier: grantee, rights: 'k' })
  }
  const grant = async (rights: string | null) => {
    if (grantee === null) return
    if (template) {
      await s.sharing.setAccountShare(
        ownerActor,
        account,
        rights === null ? { grantee, remove: true } : { grantee, rights: { mailbox: rights }, send: null },
      )
      return
    }
    await owner.setAcl(mailbox, { identifier: grantee, rights }).catch((err: { code?: string }) => {
      // a destructive operation may have removed the mailbox already
      if (err.code !== 'STORE_NO_MAILBOX') throw err
    })
  }
  if (c.grant !== null) await grant(c.grant)
  const conn = await s.connect(who)
  const x: Env = {
    s,
    c: conn,
    who,
    principal: who as string as PrincipalId,
    isOwner: who === ownerWho,
    account,
    owner,
    mailbox,
    uid,
    spare,
    name: who === ownerWho ? local : `${OTHER}/${ownerWho}/${local}`,
    n,
    selected: false,
    accepts: acceptable(c, op.selects === true),
  }
  try {
    if (c.actor !== 'revoked') return await op.run(x)
    const accepts = x.accepts
    x.accepts = ['allowed']
    const first = await op.run(x)
    assert.equal(first, 'allowed', `${c.row.id}: allowed before the revocation`)
    await grant(null)
    x.uid = x.spare
    x.accepts = accepts
    return await op.run(x)
  } finally {
    conn.close()
    if (grantee !== null && c.actor !== 'revoked') await grant(null)
    await owner.close()
  }
}

const pg = lazyPostgres()
after(() => pg.stop())

const STORES: readonly {
  readonly name: string
  readonly store: (dir: string) => Promise<Record<string, unknown>>
  readonly drop?: (config: Record<string, unknown>) => Promise<void>
}[] = [
  { name: 'memory', store: async () => ({}) },
  {
    name: 'sqlite',
    store: async (dir) => ({
      main: { driver: 'sqlite', blob: 'memory', search: 'none' },
      sqlite: { dir: path.join(dir, 'accounts') },
      processes: { count: 0 },
    }),
  },
  {
    name: 'postgres',
    store: async () => ({
      main: { driver: 'postgres', blob: 'memory', search: 'none' },
      postgres: { url: await pg.url(), schema: freshSchema() },
    }),
    drop: async (config) => {
      const { url, schema } = config.postgres as { url: string; schema: string }
      await dropSchema(url, schema)
    },
  },
]

for (const { name, store, drop } of STORES)
  describe(`IMAP rows of the sharing enforcement matrix, end to end (${name} store)`, () => {
    let s: SharingServer
    let dir: string
    let config: Record<string, unknown>
    before(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s2-imap-matrix-'))
      config = await store(dir)
      s = await startSharingServer(config)
    })
    after(async () => {
      await s?.close()
      await drop?.(config)
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const cases = expandMatrix()
    const rows = [...new Set(cases.filter((c) => c.row.protocol === 'imap').map((c) => c.row))]

    it('every IMAP row has an operation', () => {
      assert.deepEqual(
        rows.map((r) => r.id).filter((id) => !OPS[id]),
        [],
      )
    })

    for (const row of rows) {
      const op = OPS[row.id] as Op
      it(row.id, async () => {
        const wrong: string[] = []
        for (const c of cases.filter((k) => k.row === row)) {
          const got = await runCase(s, c, op)
          const ok = acceptable(c, op.selects === true)
          if (!ok.includes(got)) wrong.push(`${c.actor} (${c.grant ?? '-'}): ${got}, expected ${ok.join(' / ')}`)
        }
        assert.deepEqual(wrong, [])
      })
    }
  })
