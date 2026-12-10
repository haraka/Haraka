import assert from 'node:assert/strict'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import type { AccountId, MailboxId, PrincipalId } from '@haraka/core'
import { waitFor } from '@haraka/testing'
import { appendVia, MESSAGE, type SharingServer, startSharingServer } from '../../imap/test/support/sharing.ts'

/** docs/reference/sharing.md §6 invariant 5: POP3 is the actor's own INBOX, whatever is shared with it. */
describe('POP3 and sharing', () => {
  let s: SharingServer
  before(async () => {
    s = await startSharingServer(
      {},
      {
        services: ['@haraka/pop3'],
        config: {
          pop3: { main: { login_requires_tls: false }, listener: { pop3: '127.0.0.1:0', pop3s: '127.0.0.1:0' } },
        },
      },
    )
  })
  after(() => s?.close())

  it("shows only the own INBOX, not a shared account's", async () => {
    const alice = await s.sharing.openMail(await s.actor('alice'), 'alice' as AccountId)
    const inbox = (await alice.find('INBOX'))?.id as MailboxId
    for (let i = 0; i < 3; i++) await appendVia(alice, inbox, MESSAGE(`pop-${i}`))
    await alice.setAcl(inbox, { identifier: 'bob' as PrincipalId, rights: 'lrswite' })
    await alice.close()
    const bob = await s.sharing.openMail(await s.actor('bob'), 'bob' as AccountId)
    await appendVia(bob, (await bob.find('INBOX'))?.id as MailboxId, MESSAGE('bob-own'))
    await bob.close()

    const port = s.started.server.listeners.find((l) => l.name === 'pop3')?.port as number
    const socket = net.connect(port, '127.0.0.1')
    socket.setEncoding('latin1')
    let buf = ''
    const reply = async () => {
      await waitFor(() => buf.includes('\r\n'), 'a POP3 reply')
      const at = buf.indexOf('\r\n')
      const line = buf.slice(0, at)
      buf = buf.slice(at + 2)
      return line
    }
    socket.on('data', (d: string) => (buf += d))
    assert.match(await reply(), /^\+OK/)
    const send = (line: string) => {
      socket.write(`${line}\r\n`)
      return reply()
    }
    assert.match(await send('USER bob'), /^\+OK/)
    assert.match(await send('PASS pw'), /^\+OK/)
    assert.match(await send('STAT'), /^\+OK 1 \d+$/)
    await send('QUIT')
    socket.destroy()
  })
})
