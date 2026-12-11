import path from 'node:path'
import type { AccountId } from 'haraka/core'
import { RawImap } from '../../../../../conformance/clients/imap-raw.ts'
import { runDetached } from '../../../../../conformance/lib/docker.ts'
import { waitForGreeting } from '../../../../../tools/lib/net.ts'
import { MESSAGE, startSharingServer } from './support/sharing.ts'

/**
 * Black-box differential of ACL and NAMESPACE responses against Dovecot 2.4 in a container (07 §10a.3: run, never
 * read). Not part of `npm test`: `node packages/kernel/suite/test/imap/dovecot-acl-diff.ts` prints both servers' replies side by
 * side. Where Haraka differs on purpose: SELECT with `lrs` is `[READ-ONLY]` (RFC 4314 §5.2); STORE of a flag the
 * grantee may not set, LISTRIGHTS without `a` and DELETEACL of a non-target are `NO [NOPERM]`; SETACL on the owner is
 * `NO [CANNOT]` (the owner holds every right); GETACL lists the owner first. The rest of the differences
 * (NAMESPACE shared, LIST of other users, GETQUOTAROOT) come from this Dovecot configuration.
 */
const PORT = 53143
const conf = path.join(import.meta.dirname, 'dovecot-acl.conf')

const OWNER = [
  'APPEND INBOX',
  'SETACL INBOX bob lrs',
  'GETACL INBOX',
  'MYRIGHTS INBOX',
  'LISTRIGHTS INBOX bob',
  'LISTRIGHTS INBOX alice',
  'SETACL INBOX bob +w',
  'SETACL INBOX bob -s',
  'SETACL INBOX bob lrz',
  'SETACL INBOX alice lr',
  'DELETEACL INBOX nosuch',
  'SETACL INBOX bob lrs',
  'GETACL INBOX',
]
const SHAREE = [
  'NAMESPACE',
  'LIST "" "Other Users/alice/*"',
  'MYRIGHTS "Other Users/alice/INBOX"',
  'GETACL "Other Users/alice/INBOX"',
  'LISTRIGHTS "Other Users/alice/INBOX" carol',
  'SETACL "Other Users/alice/INBOX" carol lr',
  'STATUS "Other Users/alice/INBOX" (MESSAGES UNSEEN)',
  'SELECT "Other Users/alice/INBOX"',
  'FETCH 1 (FLAGS)',
  'STORE 1 +FLAGS (\\Flagged)',
  'STORE 1 +FLAGS (\\Seen)',
  'FETCH 1 (FLAGS)',
  'SELECT "Other Users/alice/Nope"',
  'MYRIGHTS "Other Users/alice/Nope"',
  'CREATE "Other Users/alice/New"',
  'GETQUOTAROOT "Other Users/alice/INBOX"',
]

async function session(port: number, user: string, pass: string, script: readonly string[]): Promise<string[][]> {
  const c = new RawImap(port)
  const timeout = <T>(p: Promise<T>, what: string) =>
    Promise.race([
      p,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what}: no answer`)), 5000)),
    ])
  await timeout(c.greeting, 'greeting')
  await timeout(c.run(`LOGIN ${user} ${pass}`), 'LOGIN')
  const out: string[][] = []
  for (const cmd of script) {
    const run = cmd.startsWith('APPEND') ? c.run(cmd, MESSAGE('diff')) : c.run(cmd)
    out.push((await timeout(run, cmd)).map((l) => l.replace(/^T\d+ /, 'T ')))
  }
  c.close()
  return out
}

if (import.meta.main) {
  const dovecot = await runDetached('s2-imap-dovecot-acl', [
    '-p',
    `127.0.0.1:${PORT}:31143`,
    '-v',
    `${conf}:/etc/dovecot/dovecot.conf:ro`,
    'dovecot/dovecot:latest',
  ])
  const ours = await startSharingServer()
  try {
    await waitForGreeting(PORT, '* OK', 30_000)
    await ours.store.ensureAccount('alice' as AccountId)
    const theirs = [...(await session(PORT, 'alice', 'pass', OWNER)), ...(await session(PORT, 'bob', 'pass', SHAREE))]
    const mine = [
      ...(await session(ours.port, 'alice', 'pw', OWNER)),
      ...(await session(ours.port, 'bob', 'pw', SHAREE)),
    ]
    for (const [i, cmd] of [...OWNER, ...SHAREE].entries()) {
      process.stdout.write(`\n>>> ${cmd}\n--- dovecot\n${theirs[i]?.join('\n')}\n--- haraka\n${mine[i]?.join('\n')}\n`)
    }
  } finally {
    await ours.close()
    await dovecot.stop()
  }
}
