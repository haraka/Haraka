import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after } from 'node:test'

import { Address } from '@haraka/email-address'
import { Header } from '@haraka/email-message'
import * as fixtures from '@haraka/test-fixtures'

// outbound/index.js loads first: hmail.js imports it, and while index.js is still loading,
// queue.js would capture a stale (empty) hmail.js export
import outbound from '../../outbound/index.js'
import TODOItem from '../../outbound/todo.js'
import queuelib from '../../outbound/queue.js'

export { outbound }
export const HMailItem = outbound.HMailItem

// a queue dir per test process, so test files can run concurrently
queuelib.queue_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-queue-'))
after(() => fs.rmSync(queuelib.queue_dir, { recursive: true, force: true }))

export const cleanQueueDir = async () => {
    for (const file of await fs.promises.readdir(queuelib.queue_dir)) {
        await fs.promises.unlink(path.join(queuelib.queue_dir, file))
    }
}

const queueMessage = async ({ mail_from, delivery_domain, mail_recipients }) => {
    const conn = fixtures.makeConnection({ withTxn: true })
    conn.transaction.mail_from = new Address(mail_from)

    const todo = new TODOItem(delivery_domain, mail_recipients, conn.transaction)
    todo.uuid = `${todo.uuid}.1`

    for (const line of [
        `From: ${mail_from}`,
        `To: ${mail_recipients.join(', ')}`,
        'MIME-Version: 1.0',
        'Content-type: text/plain; charset=us-ascii',
        'Subject: Some subject here',
        '',
        'Some email body here',
    ]) {
        conn.transaction.add_data(Buffer.from(`${line}\r\n`))
    }
    conn.transaction.message_stream.add_line_end()

    const hmails = []
    await outbound.process_delivery([], todo, hmails)
    if (hmails.length === 0) throw new Error('No hmail produced')
    return hmails[0]
}

/** Queues a message and resolves with its HMailItem, once loaded. */
export const mockHMailItem = async ({
    mail_from = 'sender@domain',
    delivery_domain = 'domain',
    mail_recipients = [new Address('recipient@domain')],
} = {}) => {
    const hmail = await queueMessage({ mail_from, delivery_domain, mail_recipients })
    hmail.hostlist = [delivery_domain]
    if (!hmail.todo) {
        await new Promise((resolve) => hmail.once('ready', resolve))
        await new Promise(setImmediate)
    }
    return hmail
}

/** Resolves with the bounce message text for an original message with these header lines. */
export const bounceFor = async (header_lines, reason = 'test reason') => {
    const hmail = await mockHMailItem()
    const header = new Header()
    header.parse(header_lines)
    return new Promise((resolve, reject) => {
        hmail.populate_bounce_message_with_headers(
            new Address('<>'),
            new Address('sender@example.com'),
            reason,
            header,
            (err, lines) => (err ? reject(err) : resolve(lines.join(''))),
        )
    })
}

/**
 * Replaces obj[method] once: it resolves after `assertion(this, ...args)` passes,
 * or rejects. `trigger` runs the code under test, and gets that reject.
 */
export const intercept = (obj, method, assertion, trigger) =>
    new Promise((resolve, reject) => {
        const orig = obj[method]
        obj[method] = function (...args) {
            obj[method] = orig
            try {
                assertion(this, ...args)
                resolve()
            } catch (e) {
                reject(e)
            }
        }
        trigger(reject)
    })

const nextFrom = (who, playbook) => (playbook[0]?.from === who ? playbook.shift() : false)

/**
 * Plays an SMTP conversation between hmail and a remote server on a mock socket.
 * Playbook entries are { from: 'remote', line } or { from: 'haraka', test, description?, end_test? },
 * where test is the expected line, or a predicate.
 */
export const playSmtpConversation = (hmail, socket, playbook, fail) => {
    hmail.try_deliver_host_on_socket(
        { bind_helo: 'haraka.test', exchange: 'remote.testhost' },
        'testhost',
        'testport',
        socket,
    )

    socket.write = (line) => {
        try {
            if (playbook.length === 0) throw new Error(`no playbook entry for: ${line}`)
            let expected
            while ((expected = nextFrom('haraka', playbook))) {
                const description = expected.description || `expected: ${expected.test}`
                if (typeof expected.test === 'function') {
                    if (!expected.test(line)) throw new Error(`${description}, got: ${line}`)
                } else if (`${expected.test}\r\n` !== line) {
                    throw new Error(`${description}, got: ${line}`)
                }
                if (expected.end_test) return
            }
        } catch (err) {
            return fail(err)
        }
        setImmediate(() => {
            let reply
            while ((reply = nextFrom('remote', playbook))) socket.emit('line', `${reply.line}\r\n`)
        })
    }

    socket.emit('line', nextFrom('remote', playbook).line)
}
