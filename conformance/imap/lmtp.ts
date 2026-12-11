import net from 'node:net'
import type { AccountId, Logger } from 'haraka/core'
import type { StoreService } from 'haraka-suite/store'

/**
 * A minimal LMTP listener (RFC 2033) that delivers into INBOX through the store, for the conformance runners: the
 * crash loop and the model test deliver with it, and each 250 names the UID (`uid=<n>`). The real delivery step is the
 * deliver package's; this one has no hooks, no Sieve and no quota checks. It adds Return-Path as the final delivery
 * does (RFC 5321 section 4.4), so the stored bytes match Dovecot's LMTP in the differential replay.
 */
export async function startLmtp(
  port: number,
  store: StoreService,
  accountOf: (rcpt: string) => AccountId | null,
  log: Logger,
): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0)
    let rcpts: AccountId[] = []
    let returnPath = ''
    let data: Buffer[] | null = null
    let busy = Promise.resolve()
    const send = (line: string) => socket.write(`${line}\r\n`)
    const deliver = async (bytes: Buffer) => {
      for (const account of rcpts) {
        try {
          await store.ensureAccount(account)
          const s = await store.open(account)
          try {
            const inbox = (await s.mailboxes()).find((m) => m.name === 'INBOX')
            const w = s.blobWriter()
            await w.write(bytes)
            const blob = await w.commit()
            if (!inbox) throw new Error('no INBOX')
            const r = await s.append(inbox.id, [{ blob, flags: [], internalDate: Date.now() }], {
              protocol: 'deliver',
              session: null,
            })
            send(`250 2.0.0 ${account} delivered uid=${r.uids[0]}`)
          } finally {
            await s.close()
          }
        } catch (err) {
          log.warn(`lmtp delivery failed: ${(err as Error).message}`)
          send(`451 4.3.0 ${account} temporary failure`)
        }
      }
      rcpts = []
    }
    const line = async (text: string) => {
      if (data) {
        if (text === '.') {
          const body = Buffer.concat([Buffer.from(`Return-Path: <${returnPath}>\r\n`, 'latin1'), ...data])
          data = null
          await deliver(body)
        } else {
          // a bare LF becomes CRLF, as Dovecot's LMTP stores it (RFC 5322 section 2.3 has no bare LF)
          const unstuffed = text.startsWith('.') ? text.slice(1) : text
          data.push(Buffer.from(`${unstuffed.replaceAll('\n', '\r\n')}\r\n`, 'latin1'))
        }
        return
      }
      const verb = text.slice(0, 4).toUpperCase()
      if (verb === 'LHLO') send('250-localhost\r\n250-PIPELINING\r\n250 8BITMIME')
      else if (verb === 'MAIL') {
        returnPath = /<([^>]*)>/.exec(text)?.[1] ?? ''
        send('250 2.1.0 ok')
      } else if (verb === 'RCPT') {
        const account = accountOf(/<([^>]*)>/.exec(text)?.[1] ?? '')
        if (account) {
          rcpts.push(account)
          send('250 2.1.5 ok')
        } else send('550 5.1.1 no such user')
      } else if (verb === 'DATA') {
        if (!rcpts.length) send('503 5.5.1 no recipients')
        else {
          data = []
          send('354 go ahead')
        }
      } else if (verb === 'RSET') {
        rcpts = []
        send('250 2.0.0 ok')
      } else if (verb === 'QUIT') {
        send('221 2.0.0 bye')
        socket.end()
      } else send('500 5.5.2 unknown command')
    }
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      for (let i = buf.indexOf('\r\n'); i >= 0; i = buf.indexOf('\r\n')) {
        const text = buf.subarray(0, i).toString('latin1')
        buf = buf.subarray(i + 2)
        busy = busy.then(() => line(text))
      }
    })
    socket.on('error', () => {})
    send('220 localhost LMTP ready')
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve())
  })
  return server
}
