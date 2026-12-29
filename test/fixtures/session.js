// Runs an SMTP client against a Connection over TCP, with scripted hooks, and reports
// what the client is told and which hooks ran. It relies on the hooks and the wire only.

import dns from 'node:dns'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'

import * as constants from '@haraka/constants'

import connection from '../../connection.js'
import plugins from '../../plugins.js'
import Server from '../../server.js'

const HOOKS = `connect_init lookup_rdns connect helo ehlo capabilities unrecognized_command quit vrfy noop rset mail
    rcpt rcpt_ok data data_post max_data_exceeded queue queue_outbound queue_ok reset_transaction disconnect`.split(
    /\s+/,
)

export const HELLO = 'EHLO client.example.com'
export const MAIL = 'MAIL FROM:<s@example.com>'
export const RCPT = 'RCPT TO:<a@example.net>'
export const BODY = 'Subject: test\r\n\r\nbody\r\n.'

// the plugins of a server that accepts mail for everyone
const DEFAULTS = {
    lookup_rdns: [constants.ok, 'client.example.com'],
    rcpt: [constants.ok],
    queue: [constants.ok],
    queue_outbound: [constants.ok],
}

/**
 * @param {Array<string | Array | Function>} script what the client does. A string is sent
 *   with a CRLF, and an array of them in one packet; either waits until every reply to what was
 *   sent has arrived. 'CLOSE' and 'RESET' drop the connection. A function gets the session.
 * @param {object} opts
 * @param {object} [opts.hooks] by name: a verdict and its message, or a function in place of the hook
 * @param {number} [opts.delay] ms before each hook answers, or undefined to answer at once
 */
export async function session(tc, script, { hooks = {}, delay, relaying = false, max_bytes } = {}) {
    const answers = { ...DEFAULTS, ...hooks }
    const ran = []
    const errors = []
    const method = (hook) =>
        async function (next, conn, params) {
            ran.push(hook)
            if (delay !== undefined) await sleep(delay)
            const answer = answers[hook]
            if (typeof answer === 'function') return answer(next, conn, params)
            next(...(answer ?? []))
        }
    const recorder = { name: 'recorder', timeout: 0, ...Object.fromEntries(HOOKS.map((h) => [h, method(h)])) }
    tc.mock.property(plugins, 'registered_plugins', { recorder })
    tc.mock.property(
        plugins,
        'registered_hooks',
        Object.fromEntries(HOOKS.map((h) => [h, [{ plugin: 'recorder', method: h, priority: 1, timestamp: 1 }]])),
    )
    tc.mock.method(dns, 'reverse', (ip, cb) => cb(null, ['client.example.com']))
    if (max_bytes) tc.mock.property(connection.cfg.max, 'bytes', max_bytes)

    let conn
    const listener = net.createServer((socket) => {
        conn = connection.createConnection(socket, listener, Server.cfg)
        conn.relaying = relaying
        const { process_data } = conn
        conn.process_data = (data) => {
            try {
                process_data.call(conn, data)
            } catch (err) {
                errors.push(`uncaught: ${err.message}`) // it would end the process
            }
        }
        conn.logerror = conn.logcrit = (...args) => errors.push(args.join(' '))
    })
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve))

    const client = net.connect(listener.address().port, '127.0.0.1')
    let received = ''
    let ended = false
    client.on('data', (data) => (received += data))
    client.on('error', () => {})
    client.on('end', () => (ended = true))
    client.on('close', () => (ended = true))
    const replies = () => received.split('\r\n').filter((line) => /^\d{3}(?: |$)/.test(line))

    let expected = 1
    let silent = false
    const until = async (done, ms = 400) => {
        const deadline = Date.now() + ms
        while (!done() && Date.now() < deadline) await sleep(1)
        return done()
    }
    const settle = async () => {
        silent ||= !(await until(() => ended || replies().length >= expected))
        await sleep(2)
    }

    const s = { conn: () => conn, client, ran, replies, until, sleep }
    try {
        await settle()
        for (const step of script) {
            if (typeof step === 'function') {
                await step(s)
            } else if (step === 'CLOSE') {
                client.end()
            } else if (step === 'RESET') {
                client.resetAndDestroy()
            } else {
                const lines = [step].flat()
                if (ended) break
                client.write(lines.map((line) => `${line}\r\n`).join(''))
                expected += lines.length
                await settle()
                expected = Math.max(expected, replies().length)
            }
        }
        await sleep(10 + (delay ?? 0) * 3)
        return {
            replies: replies().map((line) => line.slice(0, 3)),
            text: received,
            hooks: [...ran],
            ended,
            silent,
            state: conn.state,
            transaction: Boolean(conn.transaction),
            counts: conn.msg_count,
            rcpts: conn.rcpt_count,
            errors,
        }
    } finally {
        client.destroy()
        conn.client.resume() // or a socket that a plugin left paused never sees the close
        await until(() => ran.includes('disconnect'))
        await sleep(2)
        await new Promise((resolve) => listener.close(resolve))
    }
}
