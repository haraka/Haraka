import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type { Server } from 'haraka'
import { createServer } from 'haraka-suite'
import { waitFor } from '@haraka/testing'

// auth.ini [main] impersonation: an operator's PLAIN login with a user's authzid opens that user's mailbox.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-auth-impersonation-'))
const fixtures = path.join(import.meta.dirname, '..', '..', '..', '..', '..', 'test', 'fixtures', 'tls')
let server: Server

before(async () => {
  const accounts = path.join(tmp, 'accounts.json')
  fs.writeFileSync(
    accounts,
    JSON.stringify({
      accounts: [
        { login: 'root@suite.test', password: 'root-password', roles: ['operator'] },
        { login: 'alice@suite.test', password: 'alice-password' },
      ],
    }),
  )
  server = await createServer({
    config: {
      services: ['@haraka/auth', 'store', '@haraka/imap'],
      me: 'mail.suite.test',
      ban: { main: { enabled: false } },
      tls: {
        main: {
          key: fs.readFileSync(path.join(fixtures, 'key.pem'), 'utf8'),
          cert: fs.readFileSync(path.join(fixtures, 'cert.pem'), 'utf8'),
        },
      },
      http: { main: { host: '127.0.0.1', port: 0 } },
      store: { main: { driver: 'memory', blob: 'memory', search: 'none' } },
      imap: { main: { login_requires_tls: false }, listener: { imap: '127.0.0.1:0', imaps: '127.0.0.1:0' } },
      auth: {
        main: { scrypt_cost: 10, scram_iterations: 4096, plaintext_without_tls: true, impersonation: true },
        directory: { path: path.join(tmp, 'directory.sqlite') },
        bootstrap: { accounts },
      },
    },
  })
  await server.listen()
})
after(async () => {
  await server?.close()
  fs.rmSync(tmp, { recursive: true, force: true })
})

async function imap() {
  const port = server.listeners.find((l) => l.name === 'imap')?.port as number
  const socket = net.connect(port, '127.0.0.1')
  let buf = ''
  socket.on('data', (d) => {
    buf += d
  })
  const until = (re: RegExp) => waitFor(() => re.test(buf), `${re} from imap`)
  await until(/^\* OK/m)
  return { send: (line: string) => socket.write(`${line}\r\n`), until, close: () => socket.destroy() }
}

test('an operator appends into the user it names; the user sees the message', async () => {
  const op = await imap()
  const plain = Buffer.from('alice@suite.test\0root@suite.test\0root-password').toString('base64')
  op.send(`a AUTHENTICATE PLAIN ${plain}`)
  await op.until(/^a OK/m)
  const message = 'Subject: moved\r\n\r\nhello\r\n'
  op.send(`b APPEND INBOX {${message.length}+}\r\n${message}`)
  await op.until(/^b OK/m)
  op.close()

  const alice = await imap()
  alice.send('c LOGIN alice@suite.test alice-password')
  await alice.until(/^c OK/m)
  alice.send('d SELECT INBOX')
  await alice.until(/^d OK/m)
  await alice.until(/^\* 1 EXISTS/m)
  alice.close()
})
