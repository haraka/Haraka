import assert from 'node:assert/strict'
import { after, before, beforeEach, describe, it } from 'node:test'
import type { AccountId, BlobId, MailboxId, PrincipalId } from 'haraka/core'
import type { MailView, MessageMeta } from '#store'
import type { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { appendVia, MESSAGE, type SharingServer, startSharingServer, wire } from './support/sharing.ts'

/** Sharing over IMAP beyond the matrix: namespaces, LIST, ACL commands, per-user state, NOTIFY (DESIGN §5.1, §6). */

const ORIGIN = { protocol: 'imap', session: null } as const
const AI = '"Other Users/alice/INBOX"'

/** Every line of a command but the tag, joined. */
const text = async (c: RawImap, cmd: string, literal?: string) =>
  (await c.run(cmd, literal)).map((l) => l.replace(/^T\d+ /, '')).join('\n')

let s: SharingServer
let alice: MailView
let inbox: MailboxId
let n = 0
const conns: RawImap[] = []
const connect = async (who: Parameters<SharingServer['connect']>[0]) => {
  const c = await s.connect(who)
  conns.push(c)
  return c
}
const grant = (mailbox: MailboxId, who: string, rights: string | null) =>
  alice.setAcl(mailbox, { identifier: who as PrincipalId, rights })
const box = async (name: string) => (await alice.createMailbox(name, {}, ORIGIN)).id

before(async () => {
  s = await startSharingServer()
  alice = await s.sharing.openMail(await s.actor('alice'), 'alice' as AccountId)
  inbox = (await alice.find('INBOX'))?.id as MailboxId
})
after(async () => {
  await alice.close()
  await s.close()
})
beforeEach(async () => {
  for (const c of conns.splice(0)) c.close()
  for (const e of await alice.getAcl(inbox)) await grant(inbox, e.identifier, null)
  n++
})

describe('namespaces and LIST', () => {
  it('NAMESPACE names the personal, other users and shared prefixes (RFC 2342)', async () => {
    const c = await connect('bob')
    assert.match(
      await text(c, 'NAMESPACE'),
      /^\* NAMESPACE \(\("" "\/"\)\) \(\("Other Users\/" "\/"\)\) \(\("Shared Folders\/" "\/"\)\)/,
    )
  })

  it("lists other users' mailboxes under placeholders, only those with l", async () => {
    const hidden = await box(`hidden-${n}`)
    await grant(hidden, 'bob', 'r')
    await grant(inbox, 'bob', 'lr')
    const c = await connect('bob')
    const all = await text(c, 'LIST "" "*"')
    assert.match(all, /\* LIST \(\\Noselect \\HasChildren\) "\/" "Other Users"\n/)
    assert.match(all, /\* LIST \(\\Noselect \\HasChildren\) "\/" "Other Users\/alice"\n/)
    assert.match(all, /\* LIST \(\\HasNoChildren\) "\/" "Other Users\/alice\/INBOX"\n/)
    assert.doesNotMatch(all, /hidden-/)
    assert.match(await text(c, 'LIST "" "%"'), /"Other Users"\n(?!.*alice)/s)
    assert.equal(
      await text(c, 'LIST "" "Other Users/%"'),
      '* LIST (\\Noselect \\HasChildren) "/" "Other Users/alice"\nOK List completed',
    )
    assert.match(
      await text(c, `LIST "" ${AI} RETURN (MYRIGHTS STATUS (MESSAGES))`),
      /\* MYRIGHTS "Other Users\/alice\/INBOX" lr\n/,
    )
    // `r` without `l`: unlisted, still selectable by name (RFC 4314 §4)
    assert.match(await text(c, `EXAMINE "Other Users/alice/hidden-${n}"`), /OK \[READ-ONLY\]/)
  })

  it('a user with nothing shared sees no placeholders', async () => {
    const c = await connect('carol')
    assert.doesNotMatch(await text(c, 'LIST "" "*"'), /Other Users/)
  })

  it('subscriptions are per user (RFC 8621 §2): LSUB and LIST (SUBSCRIBED)', async () => {
    const mb = await box(`subs-${n}`)
    await grant(mb, 'bob', 'lr')
    const name = `"Other Users/alice/subs-${n}"`
    const b = await connect('bob')
    assert.match(await text(b, `LSUB "" "*"`), new RegExp(`LSUB \\(\\) "/" ${name.replaceAll('/', '\\/')}`))
    assert.equal(wire(await b.run(`UNSUBSCRIBE ${name}`)), 'allowed')
    assert.doesNotMatch(await text(b, 'LIST (SUBSCRIBED) "" "*"'), new RegExp(`subs-${n}`))
    assert.equal(wire(await b.run(`SUBSCRIBE ${name}`)), 'allowed')
    assert.match(await text(b, 'LIST (SUBSCRIBED) "" "*"'), new RegExp(`subs-${n}`))
    assert.doesNotMatch(await text(await connect('alice'), 'LSUB "" "*"'), new RegExp(`subs-${n}`))
    assert.equal(wire(await b.run('UNSUBSCRIBE "Other Users/nobody/x"')), 'allowed')
  })

  it('CREATE and RENAME keep to one account and never make a namespace root', async () => {
    const c = await connect('bob')
    assert.equal(wire(await c.run('CREATE "Other Users"')), 'NO [CANNOT]')
    assert.equal(wire(await c.run('CREATE "Other Users/alice"')), 'NO [CANNOT]')
    assert.equal(wire(await c.run('CREATE "Shared Folders/x/"')), 'NO [CANNOT]')
    assert.equal(wire(await c.run('CREATE "Other Users/zed/new"')), 'NO [NOPERM]')
    const mb = await box(`ren-${n}`)
    await grant(mb, 'bob', 'lrx')
    assert.equal(wire(await c.run(`RENAME "Other Users/alice/ren-${n}" mine-${n}`)), 'NO [CANNOT]')
    assert.equal(wire(await c.run(`RENAME INBOX "Other Users/alice/x-${n}"`)), 'NO [CANNOT]')
  })

  it("an account template with k creates top-level mailboxes in the owner's account", async () => {
    const erin = await s.actor('erin')
    await s.sharing.setAccountShare(erin, 'erin' as AccountId, {
      grantee: 'bob' as PrincipalId,
      rights: { mailbox: 'lrk' },
      send: null,
    })
    const c = await connect('bob')
    assert.equal(wire(await c.run(`CREATE "Other Users/erin/made-${n}"`)), 'allowed')
    assert.match(await text(c, 'LIST "" "Other Users/erin/*"'), new RegExp(`"Other Users/erin/made-${n}"`))
    await s.sharing.setAccountShare(erin, 'erin' as AccountId, { grantee: 'bob' as PrincipalId, remove: true })
  })
})

describe('ACL commands (RFC 4314)', () => {
  it('GETACL names the owner and grantees by login, groups as $name; MYRIGHTS adds c and d', async () => {
    await grant(inbox, 'bob', 'lrsa')
    await grant(inbox, 'team', 'lr')
    await grant(inbox, 'anyone', 'l')
    const c = await connect('bob')
    assert.equal(
      await text(c, `GETACL ${AI}`),
      `* ACL ${AI} alice lrswipkxteacd bob lrsa $team lr anyone l\nOK Getacl completed`,
    )
    assert.equal(await text(c, `MYRIGHTS ${AI}`), `* MYRIGHTS ${AI} lrsa\nOK Myrights completed`)
    assert.match(
      await text(c, `LISTRIGHTS ${AI} alice`),
      /LISTRIGHTS "Other Users\/alice\/INBOX" alice lrswipkxteacd\n/,
    )
    assert.match(await text(c, `LISTRIGHTS ${AI} carol`), /carol "" l r s w i p k x t e a c d\n/)
  })

  it('SETACL: modifiers, BAD letters, the owner CANNOT, one answer for every non-target (invariant 3)', async () => {
    await grant(inbox, 'bob', 'lrswa')
    const c = await connect('bob')
    assert.equal(wire(await c.run(`SETACL ${AI} carol lr`)), 'allowed')
    assert.equal(wire(await c.run(`SETACL ${AI} carol +s`)), 'allowed')
    assert.equal(wire(await c.run(`SETACL ${AI} carol -l`)), 'allowed')
    assert.equal((await alice.getAcl(inbox)).find((e) => e.identifier === 'carol')?.rights, 'rs')
    assert.equal(wire(await c.run(`SETACL ${AI} carol lrz`)), 'BAD')
    assert.equal(wire(await c.run(`SETACL ${AI} carol lrk`)), 'NO [NOPERM]')
    assert.equal(wire(await c.run(`SETACL ${AI} alice lr`)), 'NO [CANNOT]')
    assert.equal(wire(await c.run(`DELETEACL ${AI} alice`)), 'NO [CANNOT]')
    const answers = new Set<string>()
    for (const who of ['dave', 'nobody', 'support', '$outsiders', 'gone'])
      answers.add((await c.run(`SETACL ${AI} ${who} lr`)).at(-1)?.replace(/^T\d+ /, '') as string)
    assert.deepEqual([...answers], ['NO [NOPERM] Not a share target'])
    assert.equal(wire(await c.run(`SETACL ${AI} $team lr`)), 'allowed')
    assert.equal(wire(await c.run(`SETACL ${AI} authenticated l`)), 'allowed')
    assert.equal((await alice.getAcl(inbox)).find((e) => e.identifier === 'anyone')?.rights, 'l')
    assert.equal(wire(await c.run(`DELETEACL ${AI} carol`)), 'allowed')
    assert.equal(wire(await c.run(`SETACL ${AI} $team ""`)), 'allowed')
    assert.deepEqual((await alice.getAcl(inbox)).map((e) => e.identifier).sort(), ['anyone', 'bob'])
  })

  it('unknown and missing mailboxes answer byte-identically (invariant 2)', async () => {
    const secret = await box(`secret-${n}`)
    await grant(inbox, 'bob', 'l')
    const c = await connect('bob')
    for (const cmd of ['SELECT', 'MYRIGHTS', 'GETACL', 'STATUS', 'DELETE']) {
      const suffix = cmd === 'STATUS' ? ' (MESSAGES)' : ''
      const answers = new Set<string>()
      for (const name of [
        `Other Users/alice/secret-${n}`,
        `Other Users/alice/none-${n}`,
        'Other Users/zed/INBOX',
        'Other Users/alice',
      ])
        answers.add((await c.run(`${cmd} "${name}"${suffix}`)).at(-1)?.replace(/^T\d+ /, '') as string)
      assert.deepEqual([...answers], ['NO [NONEXISTENT] Mailbox does not exist'], cmd)
    }
    assert.ok(secret)
  })
})

describe('per-user state, rights in selected state', () => {
  it('per-user \\Seen: the sharee reading leaves the owner unseen (invariant 4); CONDSTORE reports its MODSEQ', async () => {
    const mb = await box(`seen-${n}`)
    await appendVia(alice, mb, MESSAGE(`seen-${n}`))
    await grant(mb, 'bob', 'lrs')
    const c = await connect('bob')
    await c.run('ENABLE CONDSTORE')
    const sel = await text(c, `SELECT "Other Users/alice/seen-${n}"`)
    assert.match(sel, /PERMANENTFLAGS \(\\Seen\)/)
    assert.match(sel, /OK \[READ-ONLY\]/)
    assert.match(await text(c, 'STORE 1 +FLAGS.SILENT (\\Seen)'), /\* 1 FETCH \(MODSEQ \(\d+\)\)/)
    assert.match(await text(c, `STATUS "Other Users/alice/seen-${n}" (UNSEEN)`), /UNSEEN 0/)
    assert.equal((await alice.status(mb)).unseen, 1)
    assert.equal(wire(await c.run('STORE 1 +FLAGS (\\Flagged)')), 'NO [NOPERM]')
  })

  it('shared seen mode: one \\Seen for the team', async () => {
    const support = await s.actor('support')
    const team = await s.sharing.openMail(support, 'support' as AccountId)
    const sinbox = (await team.find('INBOX'))?.id as MailboxId
    await s.sharing.setAccountSettings(support, 'support' as AccountId, { seen: 'shared' })
    await s.sharing.setAccountShare(support, 'support' as AccountId, {
      grantee: 'team' as PrincipalId,
      rights: { mailbox: 'lrswite' },
      send: null,
    })
    await appendVia(team, sinbox, MESSAGE(`team-${n}`))
    const c = await connect('bob')
    assert.match(await text(c, 'LIST "" "Shared Folders/*"'), /"Shared Folders\/support\/INBOX"/)
    assert.match(await text(c, 'SELECT "Shared Folders/support/INBOX"'), /OK \[READ-WRITE\]/)
    await c.run('FETCH 1:* BODY[]')
    assert.equal((await team.status(sinbox)).unseen, 0)
    await s.sharing.setAccountShare(support, 'support' as AccountId, { grantee: 'team' as PrincipalId, remove: true })
    await team.close()
  })

  it('a session that opened the account follows its change from per-user to shared \\Seen', async () => {
    const mb = await box(`mode-${n}`)
    await appendVia(alice, mb, MESSAGE(`mode-${n}`))
    await grant(mb, 'bob', 'lrs')
    const name = `"Other Users/alice/mode-${n}"`
    const c = await connect('bob')
    assert.match(await text(c, `STATUS ${name} (UNSEEN)`), /UNSEEN 1/)
    const owner = await connect('alice')
    await owner.run(`SELECT mode-${n}`)
    await owner.run('STORE 1 +FLAGS.SILENT (\\Seen)')
    assert.match(await text(c, `STATUS ${name} (UNSEEN)`), /UNSEEN 1/)
    const aliceActor = await s.actor('alice')
    await s.sharing.setAccountSettings(aliceActor, 'alice' as AccountId, { seen: 'shared' })
    try {
      const deadline = Date.now() + 5000
      let answer = ''
      while (Date.now() < deadline && !/UNSEEN 0/.test(answer)) {
        answer = await text(c, `STATUS ${name} (UNSEEN)`)
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.match(answer, /UNSEEN 0/)
    } finally {
      await s.sharing.setAccountSettings(aliceActor, 'alice' as AccountId, { seen: 'per-user' })
    }
  })

  it('w brings READ-WRITE and \\*; EXAMINE permits nothing', async () => {
    await grant(inbox, 'bob', 'lrsw')
    const c = await connect('bob')
    const sel = await text(c, `SELECT ${AI}`)
    assert.match(sel, /PERMANENTFLAGS \(\\Answered \\Flagged \\Seen \\Draft \\\*\)/)
    assert.match(sel, /OK \[READ-WRITE\]/)
    assert.match(await text(c, `EXAMINE ${AI}`), /PERMANENTFLAGS \(\)/)
  })

  it('a revocation while selected answers NO [NOPERM] and keeps the session', async () => {
    await appendVia(alice, inbox, MESSAGE(`rev-${n}`))
    await grant(inbox, 'bob', 'lr')
    const c = await connect('bob')
    assert.equal(wire(await c.run(`SELECT ${AI}`)), 'allowed')
    await grant(inbox, 'bob', null)
    assert.equal(wire(await c.run('FETCH 1 BODY.PEEK[]')), 'NO [NOPERM]')
    assert.equal(wire(await c.run('UID SEARCH ALL')), 'NO [NOPERM]')
    assert.equal(wire(await c.run('NOOP')), 'allowed')
    assert.equal(wire(await c.run('CLOSE')), 'allowed')
  })

  it("QRESYNC on a shared mailbox reports the actor's own flag changes, never the owner's \\Seen", async () => {
    const mb = await box(`qr-${n}`)
    await appendVia(alice, mb, MESSAGE(`qr-${n}`))
    await grant(mb, 'bob', 'lrsw')
    const name = `"Other Users/alice/qr-${n}"`
    const one = await connect('bob')
    await one.run('ENABLE QRESYNC')
    const sel = await text(one, `SELECT ${name}`)
    const validity = /UIDVALIDITY (\d+)/.exec(sel)?.[1]
    const modseq = /HIGHESTMODSEQ (\d+)/.exec(sel)?.[1]
    await one.run('LOGOUT')
    await alice.store(mb, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
    const two = await connect('bob')
    await two.run(`SELECT ${name}`)
    assert.match(await text(two, 'UID STORE 1 +FLAGS.SILENT ($Mine)'), /OK/)
    await two.run('LOGOUT')
    const three = await connect('bob')
    await three.run('ENABLE QRESYNC')
    const resync = await text(three, `SELECT ${name} (QRESYNC (${validity} ${modseq}))`)
    const fetch = /\* 1 FETCH \(UID 1 FLAGS \(([^)]*)\)/.exec(resync)?.[1] ?? ''
    assert.ok(fetch.includes('$Mine'), resync)
    assert.ok(!fetch.includes('\\Seen'), resync)
  })

  it("IDLE on a shared mailbox: the owner's \\Seen stays the owner's", async () => {
    const mb = await box(`idle-${n}`)
    await appendVia(alice, mb, MESSAGE(`idle-${n}`))
    await grant(mb, 'bob', 'lrs')
    const c = await connect('bob')
    await c.run(`SELECT "Other Users/alice/idle-${n}"`)
    c.socket.write('I IDLE\r\n')
    assert.match((await c.waitLine(2000)) ?? '', /^\+ /)
    await alice.store(mb, { ranges: [[1, 1]] }, { op: 'add', flags: ['\\Seen'] }, null, ORIGIN)
    const seen: string[] = []
    for (let line = await c.waitLine(500); line !== null; line = await c.waitLine(300)) seen.push(line)
    assert.ok(!seen.some((l) => l.includes('\\Seen')), seen.join('\n'))
    c.socket.write('DONE\r\n')
  })

  it('/private metadata is per user; /shared needs w', async () => {
    const mb = await box(`meta-${n}`)
    await grant(mb, 'bob', 'lr')
    const name = `"Other Users/alice/meta-${n}"`
    const c = await connect('bob')
    assert.equal(wire(await c.run(`SETMETADATA ${name} (/private/comment "bob's")`)), 'allowed')
    assert.equal(wire(await c.run(`SETMETADATA ${name} (/shared/comment "x")`)), 'NO [NOPERM]')
    assert.match(await text(c, `GETMETADATA ${name} /private/comment`), /bob's/)
    const a = await connect('alice')
    assert.doesNotMatch(await text(a, `GETMETADATA meta-${n} /private/comment`), /bob's/)
  })
})

describe('across accounts', () => {
  it('NOTIFY follows an account shared after NOTIFY SET: its mailboxes arrive as new names', async () => {
    const c = await connect('carol')
    assert.equal(
      wire(await c.run('NOTIFY SET (subtree "Other Users" (MessageNew MessageExpunge MailboxName))')),
      'allowed',
    )
    c.drain()
    const erin = await s.sharing.openMail(await s.actor('erin'), 'erin' as AccountId)
    const mb = (await erin.createMailbox(`late-${n}`, {}, ORIGIN)).id
    await erin.setAcl(mb, { identifier: 'carol' as PrincipalId, rights: 'lr' })
    assert.equal(await c.waitLine(2000), `* LIST () "/" "Other Users/erin/late-${n}"`)
    await appendVia(erin, mb, MESSAGE(`late-${n}`))
    assert.match((await c.waitLine(2000)) ?? '', new RegExp(`^\\* STATUS "Other Users/erin/late-${n}" \\(MESSAGES 1`))
    await erin.setAcl(mb, { identifier: 'carol' as PrincipalId, rights: null })
    await erin.close()
  })

  it('COPY and MOVE between accounts keep the blob (invariant 10); APPEND counts against the owner', async () => {
    const mb = await box(`copy-${n}`)
    await appendVia(alice, mb, MESSAGE(`copy-${n}`))
    await grant(mb, 'bob', 'lrite')
    const c = await connect('bob')
    const bob = await s.store.open('bob' as AccountId)
    const bobInbox = (await bob.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
    const blobOf = async (store: { fetchMeta: MailView['fetchMeta'] }, id: MailboxId, uid: number) => {
      for await (const page of store.fetchMeta(id, { ranges: [[uid, uid]] }, ['blob'], {})) return page[0]?.blob
    }
    await c.run(`SELECT "Other Users/alice/copy-${n}"`)
    const copied = (await c.run('UID COPY 1 INBOX')).at(-1) as string
    const to = Number(/COPYUID \d+ 1 (\d+)/.exec(copied)?.[1])
    assert.equal(await blobOf(bob, bobInbox, to), await blobOf(alice, mb, 1))
    assert.match(await text(c, 'UID MOVE 1 INBOX'), /\* 1 EXPUNGE/)
    assert.equal((await alice.status(mb)).messages, 0)
    const usage = async (v: { quota: MailView['quota'] }) => (await v.quota())[0]?.resources.get('STORAGE')?.usage ?? 0
    const [ownBefore, bobBefore] = [await usage(alice), await usage(bob)]
    assert.equal(wire(await c.run(`APPEND "Other Users/alice/copy-${n}"`, MESSAGE(`appended-${n}`))), 'allowed')
    assert.ok((await usage(alice)) > ownBefore)
    assert.equal(await usage(bob), bobBefore)
    assert.match(
      await text(c, `GETQUOTAROOT "Other Users/alice/copy-${n}"`),
      /QUOTAROOT "Other Users\/alice\/copy-\d+" "Other Users\/alice"/,
    )
    // the owner's limits, not the actor's (bob has none)
    assert.match(
      await text(c, 'GETQUOTA "Other Users/alice"'),
      /\* QUOTA "Other Users\/alice" \(STORAGE \d+ 10240 MESSAGE \d+ 1000\)/,
    )
    assert.match(await text(c, 'GETQUOTAROOT INBOX'), /\* QUOTA "" \(\)/)
    await bob.close()
  })

  it('MULTISEARCH reaches shared mailboxes it may read', async () => {
    const mb = await box(`ms-${n}`)
    await appendVia(alice, mb, MESSAGE(`needle-${n}`))
    await grant(mb, 'bob', 'lr')
    const c = await connect('bob')
    assert.match(
      await text(c, 'ESEARCH IN (subtree "Other Users") SUBJECT needle'),
      new RegExp(`MAILBOX "Other Users/alice/ms-${n}" UIDVALIDITY \\d+\\) UID ALL 1`),
    )
  })

  it("NOTIFY reports the owner's changes to shared mailboxes and nothing of the others (invariant 7)", async () => {
    const mb = await box(`nt-${n}`)
    const secret = await box(`nt-secret-${n}`)
    await grant(mb, 'bob', 'lr')
    const c = await connect('bob')
    assert.equal(
      wire(await c.run('NOTIFY SET (subtree "Other Users" (MessageNew MessageExpunge MailboxName))')),
      'allowed',
    )
    c.drain()
    await appendVia(alice, secret, MESSAGE(`s-${n}`))
    await appendVia(alice, mb, MESSAGE(`v-${n}`))
    const late = await box(`nt-late-${n}`)
    await grant(late, 'bob', 'lr')
    const seen: string[] = []
    for (let line = await c.waitLine(2000); line !== null; line = await c.waitLine(300)) seen.push(line)
    assert.ok(
      seen.some((l) => l.startsWith(`* STATUS "Other Users/alice/nt-${n}" (MESSAGES 1`)),
      seen.join('\n'),
    )
    assert.ok(
      seen.some((l) => l === `* LIST () "/" "Other Users/alice/nt-late-${n}"`),
      seen.join('\n'),
    )
    assert.ok(!seen.some((l) => l.includes('secret')), seen.join('\n'))
    for (const filter of [`mailboxes "Other Users/alice/nt-${n}"`, 'subscribed']) {
      assert.equal(wire(await c.run(`NOTIFY SET STATUS (${filter} (MessageNew MessageExpunge))`)), 'allowed')
      c.drain()
      await appendVia(alice, mb, MESSAGE(`w-${n}`))
      const line = await c.waitLine(2000)
      assert.match(line ?? '', new RegExp(`^\\* STATUS "Other Users/alice/nt-${n}"`), filter)
    }
  })
})

describe('Authentication-Results in what a sharee writes (RFC 8601 §5)', () => {
  const forged = (n: number) =>
    'Authentication-Results: (x) MX.test; dmarc=pass header.from=bank.example\r\n' +
    `Authentication-Results: other.example; none\r\n${MESSAGE(`ar-${n}`)}`
  const renamed = (n: number) => `Original-${forged(n)}`
  /** The newest message of a mailbox, as stored. */
  const last = async (view: Pick<MailView, 'fetchMeta' | 'openPart' | 'status'>, id: MailboxId) => {
    const uid = ((await view.status(id)).uidNext as number) - 1
    for await (const page of view.fetchMeta(id, { ranges: [[uid, uid]] }, ['blob', 'size'], {})) {
      const m = page[0] as MessageMeta
      const stream = await view.openPart({ blob: m.blob as BlobId, start: 0, end: m.size as number })
      return Buffer.from(await new Response(stream).arrayBuffer()).toString('latin1')
    }
    return ''
  }

  it("APPEND and COPY into the owner's mailbox rename the fields claiming this server; the sharee's own keep them", async () => {
    const mb = await box(`ar-${n}`)
    await grant(mb, 'bob', 'lrsi')
    const c = await connect('bob')
    assert.equal(wire(await c.run(`APPEND "Other Users/alice/ar-${n}"`, forged(n))), 'allowed')
    assert.equal(await last(alice, mb), renamed(n))
    assert.equal(wire(await c.run('APPEND INBOX', forged(n))), 'allowed')
    const bob = await s.store.open('bob' as AccountId)
    const bobInbox = (await bob.mailboxes()).find((m) => m.name === 'INBOX')?.id as MailboxId
    assert.equal(await last(bob, bobInbox), forged(n))
    await c.run('SELECT INBOX')
    const uid = ((await bob.status(bobInbox)).uidNext as number) - 1
    assert.equal(wire(await c.run(`UID COPY ${uid} "Other Users/alice/ar-${n}"`)), 'allowed')
    assert.equal(await last(alice, mb), renamed(n))
    await bob.close()
  })
})
