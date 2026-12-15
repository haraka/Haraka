import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import type { AccountId, Grantee, MailboxId, PrincipalId } from '#core'
import { expandMatrix, type MatrixCase } from '../../../../conformance/sharing/matrix.ts'
import { waitFor } from '@haraka/testing'
import type { Who } from '../../suite/test/imap/support/sharing.ts'
import { type MailServer, startMailServer } from './sharing-mail.ts'

/**
 * The SMTP and Sieve rows of the enforcement matrix (docs/reference/sharing.md §6), every case of `expandMatrix`, end to
 * end through createServer (store + smtp + deliver): grants through the sharing service, the actor's submission or
 * Sieve script over SMTP, the outcome read back from the store.
 */

const ORIGIN = { protocol: 'imap', session: null } as const
let serial = 0

interface Case {
  readonly s: MailServer
  readonly who: Who
  readonly owner: Who
  readonly n: number
  readonly local: string
}

const address = (who: Who) => `${who}@${who === 'dave' ? 't2' : 't1'}.example`

/** Submission by `who` with From: the owner; the on-behalf row names the actor in Sender. */
const submit =
  (sender: boolean) =>
  async (x: Case): Promise<string> => {
    const headers = `From: ${address(x.owner)}\r\n${sender && x.who !== x.owner ? `Sender: ${address(x.who)}\r\n` : ''}`
    const reply = await x.s.send({ as: x.who, mailFrom: address(x.who), to: 'carol@t1.example', headers })
    if (reply.startsWith('250 ')) return 'allowed'
    return /^550 5\.7\.1 /.test(reply) ? '550 5.7.1' : reply
  }

/** Delivery to `who` whose script files into the owner's mailbox: filed there, or kept in `who`'s INBOX. */
async function fileinto(x: Case): Promise<string> {
  const target = x.who === x.owner ? x.local : `Other Users/${x.owner}/${x.local}`
  await x.s.sieve(x.who, `require "fileinto";\nfileinto "${target}";`)
  const subject = `case ${x.n} ${++serial}`
  const reply = await x.s.send({
    listener: 'mx',
    mailFrom: 'x@far.test',
    to: address(x.who),
    headers: `From: x@far.test\r\nSubject: ${subject}\r\n`,
  })
  assert.match(reply, /^250 /)
  const holds = async (who: Who, box: string) =>
    (await x.s.messages(who, box, 0)).some((m) => m.includes(`Subject: ${subject}\r\n`))
  return waitFor(
    async () => ((await holds(x.owner, x.local)) && 'allowed') || ((await holds(x.who, 'INBOX')) && 'kept in INBOX'),
    `${subject} filed or kept`,
    { intervalMs: 20 },
  )
}

const OPS: Readonly<Record<string, (x: Case) => Promise<string>>> = {
  'smtp.from.as': submit(false),
  'smtp.from.on-behalf': submit(true),
  'sieve.fileinto': fileinto,
}

async function runCase(s: MailServer, c: MatrixCase, op: (x: Case) => Promise<string>): Promise<string> {
  const owner: Who = c.row.kind === 'account' ? 'erin' : 'alice'
  const who: Who = c.actor === 'owner' ? owner : c.actor === 'other-tenant' ? 'dave' : 'bob'
  const grantee: Grantee | null =
    c.actor === 'owner' || c.actor === 'none'
      ? null
      : c.actor === 'group'
        ? ('team' as PrincipalId)
        : c.actor === 'anyone' || c.actor === 'other-tenant'
          ? 'anyone'
          : ('bob' as PrincipalId)
  const n = ++serial
  const ownerActor = await s.actor(owner)
  const view = await s.own(owner)
  const local = `case-${n}`
  let mailbox = '' as MailboxId
  if (c.row.kind !== 'account') mailbox = (await view.createMailbox(local, {}, ORIGIN)).id
  const grant = async (on: boolean) => {
    if (grantee === null) return
    if (c.row.kind === 'account')
      await s.sharing.setAccountShare(
        ownerActor,
        owner as string as AccountId,
        on ? { grantee, rights: {}, send: c.send } : { grantee, remove: true },
      )
    else await view.setAcl(mailbox, { identifier: grantee, rights: on ? c.grant : null })
  }
  if (c.grant !== null || c.send !== null) await grant(true)
  const x: Case = { s, who, owner, n, local }
  try {
    if (c.actor !== 'revoked') return await op(x)
    assert.equal(await op(x), 'allowed', `${c.row.id}: allowed before the revocation`)
    await grant(false)
    return await op(x)
  } finally {
    if (c.actor !== 'revoked') await grant(false)
    await view.close()
  }
}

const STORES: readonly { readonly name: string; readonly store: (dir: string) => Record<string, unknown> }[] = [
  { name: 'memory', store: () => ({}) },
  {
    name: 'sqlite',
    store: (dir) => ({
      main: { driver: 'sqlite', blob: 'memory', search: 'none' },
      sqlite: { dir: path.join(dir, 'accounts') },
      processes: { count: 0 },
    }),
  },
]

for (const { name, store } of STORES)
  describe(`SMTP and Sieve rows of the sharing enforcement matrix, end to end (${name} store)`, () => {
    let s: MailServer
    let dir: string
    before(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-s6-matrix-'))
      s = await startMailServer(store(dir))
    })
    after(async () => {
      await s?.close()
      fs.rmSync(dir, { recursive: true, force: true })
    })
    const cases = expandMatrix().filter((c) => c.row.protocol === 'smtp' || c.row.protocol === 'sieve')
    const rows = [...new Set(cases.map((c) => c.row))]

    it('every SMTP and Sieve row has an operation', () => {
      assert.deepEqual(
        rows.map((r) => r.id).filter((id) => !OPS[id]),
        [],
      )
    })

    for (const row of rows)
      it(row.id, async () => {
        const wrong: string[] = []
        for (const c of cases.filter((k) => k.row === row)) {
          const got = await runCase(s, c, OPS[row.id] as (x: Case) => Promise<string>)
          if (got !== c.expect) wrong.push(`${c.actor} (${c.grant ?? c.send ?? '-'}): ${got}, expected ${c.expect}`)
        }
        assert.deepEqual(wrong, [])
      })
  })
