// biome-ignore-all lint/suspicious/noImplicitAnyLet: ported from haraka-test-fixtures 1.7.2 as written
// biome-ignore-all lint/suspicious/noAssignInExpressions: ported from haraka-test-fixtures 1.7.2 as written
// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import { Address } from '@haraka/email-address'

import { createConnection } from '@haraka/legacy'
import { Transaction } from '@haraka/legacy'

type Cb = (err: unknown, hmail?: any) => void

export function createHMailItem(outbound: any, options: Record<string, any>, callback: Cb) {
  const mailFrom = options.mail_from || 'sender@domain'
  const domain = options.delivery_domain || 'domain'
  const recipients = options.mail_recipients || [new Address('recipient@domain')]
  const conn = createConnection()
  // haraka-test-fixtures passes no cfg here, so its add_data throws on the first header line.
  conn.transaction = new Transaction('someuuid', conn.cfg as never)
  conn.transaction.mail_from = new Address(mailFrom)
  const todo = new outbound.TODOItem(domain, recipients, conn.transaction)
  todo.uuid = `${todo.uuid}.1`
  const contents = [
    `From: ${mailFrom}`,
    `To: ${recipients.join(', ')}`,
    'MIME-Version: 1.0',
    'Content-type: text/plain; charset=us-ascii',
    'Subject: Some subject here',
    '',
    'Some email body here',
    '',
  ]
  for (const line of contents.join('\n').split(/(?<=\n)/))
    conn.transaction.add_data(Buffer.from(line.replace(/\r?\n?$/, '\r\n')))
  conn.transaction.message_stream.add_line_end()
  const hmails: any[] = []
  outbound.exports.process_delivery([], todo, hmails, (err: unknown) => {
    if (err) return callback(`process_delivery error: ${err}`)
    if (hmails.length === 0) return callback('No hmail producted')
    for (const hmail of hmails) {
      hmail.hostlist = [domain]
      callback(null, hmail)
    }
  })
}

export function newMockHMailItem(
  outbound: any,
  test: any,
  options: Record<string, any> | undefined,
  callback: (hmail: any) => void,
) {
  createHMailItem(outbound, options || {}, (err, hmail) => {
    if (err) {
      test.ok(false, `Could not create HMailItem: ${err}`)
      test.done()
      return
    }
    if (hmail.todo) return callback(hmail)
    hmail.once('ready', () => process.nextTick(() => callback(hmail)))
  })
}

const nextEntry = (from: string, playbook: any[]) =>
  playbook.length && playbook[0].from === from ? playbook.shift() : false

export function playTestSmtpConversation(hmail: any, socket: any, test: any, playbook: any[], callback: () => void) {
  hmail.try_deliver_host_on_socket(
    { bind_helo: 'haraka.test', exchange: 'remote.testhost' },
    'testhost',
    'testport',
    socket,
  )
  socket.write = (line: string) => {
    if (playbook.length === 0) {
      test.ok(false, 'missing next playbook entry')
      test.done()
      return
    }
    let expected
    while ((expected = nextEntry('haraka', playbook)) !== false) {
      if (typeof expected.test === 'function')
        test.ok(expected.test(line), expected.description || `Expected that line works with func: ${expected.test}`)
      else
        test.equals(`${expected.test}\r\n`, line, expected.description || `Expected that line equals: ${expected.test}`)
      if (expected.end_test === true) {
        setTimeout(callback, 0)
        return
      }
    }
    setTimeout(() => {
      let msg
      while ((msg = nextEntry('remote', playbook)) !== false) socket.emit('line', `${msg.line}\r\n`)
    }, 0)
  }
  socket.emit('line', nextEntry('remote', playbook).line)
}
