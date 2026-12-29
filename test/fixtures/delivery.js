// Delivers a queued message to scripted servers over TCP, and reports what became of it.
// It relies on the queue, the hooks and the wire only, not on how HMailItem does its work.

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import readline from 'node:readline'
import tls from 'node:tls'
import { setTimeout as sleep } from 'node:timers/promises'

import { Address } from '@haraka/email-address'

import { HMailItem, cleanQueueDir, mockHMailItem, outbound } from './outbound.js'
import client_pool from '../../outbound/client_pool.js'
import queuelib from '../../outbound/queue.js'
import plugins from '../../plugins.js'

const CONFIG = path.resolve(import.meta.dirname, '../config')
const DEFAULT_REPLIES = {
    connect: '220 mx ESMTP',
    EHLO: '250 mx',
    LHLO: '250 mx',
    HELO: '250 mx',
    STARTTLS: '220 go ahead',
    MAIL: '250 sender ok',
    RCPT: '250 recipient ok',
    DATA: '354 go ahead',
    '.': '250 queued',
    QUIT: '221 bye',
}

// a server that stalls is timed out at once, rather than after minutes
export function time_out_stall(tc, socket, servers) {
    const raw = socket.targetsocket // TLS replaces it
    const timer = setInterval(() => {
        const server = servers.find((s) => s.port === raw.remotePort)
        // a real timeout comes long after the client has read every reply
        if (!server?.stalled || raw.bytesRead < server.raw.bytesWritten) return
        server.stalled = 0
        socket.emit('timeout')
    }, 5)
    tc.after(() => clearInterval(timer))
}

/**
 * A server that answers each command from `replies`, over the defaults. A key is a verb,
 * 'connect', '.', or 'RCPT <user>'. A reply is a line, an array of lines, or an action:
 * 'CLOSE' drops the connection, 'STALL' never answers again. After TLS, 'TLS <verb>' wins.
 * `mid_body` is sent once the first line of the message arrives. `stays_open` leaves it to the client to close after QUIT. An array for AUTH has one reply for each line the client sends in the exchange.
 */
export async function scriptedServer(replies = {}, { lmtp = false } = {}) {
    const server = { commands: [], messages: [], stalled: 0, open: 0 }
    const sockets = new Set()

    const listener = net.createServer((raw) => {
        sockets.add(raw)
        server.raw = raw
        server.open++
        raw.on('close', () => {
            sockets.delete(raw)
            server.open--
        })
        raw.on('error', () => {})
        serve(raw, false)
    })

    function serve(socket, secured) {
        let rcpts = []
        let body = null
        const lines = readline.createInterface({ input: socket, crlfDelay: 0 })
        lines.on('error', () => {}) // readline repeats the errors of its input

        const reply_to = (...keys) => {
            if (secured) keys.unshift(...keys.map((key) => `TLS ${key}`))
            const key = keys.find((k) => k in replies) ?? keys.at(-1)
            return replies[key] ?? DEFAULT_REPLIES[key] ?? '500 what?'
        }
        let stalled = false
        const answer = (reply) => {
            if (stalled) return
            for (const line of [reply].flat()) {
                if (line === 'CLOSE') return socket.destroy()
                if (line === 'STALL') {
                    stalled = true
                    return server.stalled++
                }
                socket.write(`${line}\r\n`)
            }
        }

        // the lines of a SASL exchange answer the challenges in replies.AUTH, one each
        let challenges = []

        lines.on('line', (line) => {
            if (challenges.length) {
                server.commands.push(line)
                return answer(challenges.shift())
            }
            if (body) {
                if (line !== '.') {
                    if (replies.mid_body && body.length === 0) answer(replies.mid_body)
                    return body.push(line)
                }
                const message = { rcpts, body: body.join('\n'), secured }
                body = null
                server.messages.push(message)
                if (!lmtp) return answer(reply_to('.'))
                for (const user of rcpts) answer(reply_to(`. ${user}`, '.'))
                return
            }
            server.commands.push(line)
            const verb = line.split(/[\s:]/)[0].toUpperCase()
            if (verb === 'RCPT') {
                const user = /<([^@>]*)/.exec(line)[1]
                const reply = reply_to(`RCPT ${user}`, 'RCPT')
                if (/^2/.test(reply)) rcpts.push(user)
                return answer(reply)
            }
            if (verb === 'MAIL') rcpts = []
            let reply = reply_to(verb)
            if (verb === 'AUTH') [reply, ...challenges] = [reply].flat()
            if (verb === 'DATA' && /^354/.test(reply)) body = []
            answer(reply)
            if (verb === 'QUIT' && !stalled && !replies.stays_open) socket.end()
            if (verb === 'STARTTLS' && /^220/.test([reply].flat()[0])) {
                lines.close()
                socket.removeAllListeners('data')
                if (replies.handshake === 'FAIL') {
                    socket.resume() // or it never sees the client close
                    return socket.end('not TLS\r\n')
                }
                const secure = new tls.TLSSocket(socket, {
                    isServer: true,
                    key: fs.readFileSync(path.join(CONFIG, 'tls_key.pem')),
                    cert: fs.readFileSync(path.join(CONFIG, 'tls_cert.pem')),
                })
                secure.on('error', () => {})
                serve(secure, true)
            }
        })
        if (!secured) answer(reply_to('connect'))
    }

    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))
    server.port = listener.address().port
    server.close = () => {
        for (const socket of sockets) socket.destroy()
        return new Promise((resolve) => listener.close(resolve))
    }
    return server
}

// a bounce has one block of fields per recipient (RFC 3464 §2.3)
function parse_bounce(text) {
    const result = {}
    for (const block of text.split('\r\n\r\n')) {
        const field = (name) => new RegExp(`^${name}: (.*?)\\r?$`, 'm').exec(block)?.[1]
        const rcpt = field('Final-Recipient')
        if (!rcpt) continue
        result[/;([^@]*)/.exec(rcpt)[1]] = [field('Action'), field('Status'), field('Diagnostic-Code')]
            .filter(Boolean)
            .join(' | ')
    }
    return result
}

/**
 * Delivers one message to `rcpts`, trying `servers` in order. Each is a script, see
 * scriptedServer(), or null for a port that refuses connections.
 *
 * @returns {Promise<object>}
 *   outcome: what became of each recipient. One with more than one fate has all of them.
 *   queued: the recipients in the queue directory.
 *   settled: whether every recipient had a fate, and every connection closed, within 3 seconds.
 *   slots: messages in delivery and waiting for it, which is negative after a double release.
 */
export async function deliver(
    tc,
    {
        servers = [{}],
        rcpts = ['a'],
        mx = {},
        num_failures = 0,
        mail_from,
        big = false,
        slow_hook = 0,
        split_error,
    } = {},
) {
    await cleanQueueDir()
    const lmtp = mx.using_lmtp === true
    const running = await Promise.all(
        servers.map(async (script) => {
            const server = await scriptedServer(script ?? {}, { lmtp })
            if (!script) await server.close()
            return server
        }),
    )

    const fates = {}
    const note = (users, fate) => {
        for (const user of users) (fates[user] ??= []).push(fate)
    }
    const users = (addresses) => addresses.map((a) => a.user)

    const hooks = []
    const recorder = {
        name: 'recorder',
        get_mx: (next) =>
            next(
                906,
                running.map(({ port }, i) => ({ exchange: '127.0.0.1', port, priority: i * 10, ...mx })),
            ),
        delivered: (next, hmail, params) => {
            hooks.push('delivered')
            note(users(params[6]), 'delivered')
            setTimeout(next, slow_hook)
        },
        deferred: (next, hmail, { err }) => {
            hooks.push('deferred')
            note(users(hmail.todo.rcpt_to), `deferred: ${err}`)
            next()
        },
    }
    tc.mock.property(plugins, 'registered_plugins', { recorder })
    tc.mock.property(
        plugins,
        'registered_hooks',
        Object.fromEntries(
            ['get_mx', 'delivered', 'deferred'].map((hook) => [hook, [{ plugin: 'recorder', method: hook }]]),
        ),
    )
    tc.mock.method(outbound, 'send_email', (from, to, text, next) => {
        for (const [user, status] of Object.entries(parse_bounce(text))) note([user], `bounced: ${status}`)
        setImmediate(() => next(906))
    })
    if (split_error) {
        tc.mock.method(HMailItem.prototype, 'split_to_new_recipients', async () => {
            throw new Error(split_error)
        })
    }
    const retries = []
    tc.mock.method(queuelib.temp_fail_queue, 'add', (file) => retries.push(file))
    HMailItem.obtls.cfg ??= undefined // unset until the first delivery, and only a property can be mocked
    tc.mock.property(HMailItem.obtls, 'cfg', { no_tls_hosts: [], force_tls_hosts: [], rejectUnauthorized: false })

    const { get_client } = client_pool
    tc.mock.method(client_pool, 'get_client', async (...args) => {
        const socket = await get_client(...args)
        time_out_stall(tc, socket, running)
        return socket
    })

    const hmail = await mockHMailItem({
        mail_from: mail_from ?? 'sender@example.com',
        delivery_domain: 'example.net',
        mail_recipients: rcpts.map((user) => new Address(`<${user}@example.net>`)),
    })
    hmail.num_failures = num_failures
    // more than fits in the socket buffers, so the server can answer before the end of it
    if (big) {
        await fs.promises.appendFile(hmail.path, `${'x'.repeat(70)}\r\n`.repeat(300_000))
        hmail.file_size = (await fs.promises.stat(hmail.path)).size
    }
    try {
        queuelib.delivery_queue.push(hmail)
        const settled = () =>
            rcpts.every((user) => fates[user]) &&
            queuelib.delivery_queue.length() === 0 &&
            running.every((server) => server.open === 0)
        const deadline = Date.now() + 3000
        while (!settled() && Date.now() < deadline) await sleep(5)
        // a second fate, or a second release of the queue slot, would come late
        await sleep(20)

        const list_queued = async () => {
            const queued = []
            for (const file of await fs.promises.readdir(queuelib.queue_dir)) {
                const todo = await queuelib._list_file(file)
                if (todo) queued.push(...todo.rcpt_to.map((a) => a.user))
                else if (fs.existsSync(`${queuelib.queue_dir}/${file}`)) queued.push('unreadable')
            }
            return queued.sort()
        }
        const deferred = rcpts.filter((user) => fates[user]?.at(-1).startsWith('deferred'))
        let queued = await list_queued()
        // Haraka doesn't wait for a finished file to be removed, which takes Windows a while
        while (queued.length > deferred.length && Date.now() < deadline) {
            await sleep(5)
            queued = await list_queued()
        }
        return {
            settled: settled(),
            outcome: Object.fromEntries(rcpts.map((user) => [user, (fates[user] ?? ['nothing']).join(' AND ')])),
            queued,
            retries: retries.length,
            slots: queuelib.get_stats().split('/').slice(0, 2).map(Number),
            servers: running,
            hooks,
        }
    } finally {
        await Promise.all(running.map((server) => server.close()))
    }
}
