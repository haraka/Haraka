// Runs the plugins that talk to a backend against scripted servers over TCP, and reports
// what the client of Haraka is told. It relies on the hooks and the wire only.

import { Address } from '@haraka/email-address'
import * as constants from '@haraka/constants'
import * as fixtures from '@haraka/test-fixtures'

import { scriptedServer, time_out_stall } from './delivery.js'
import tls_socket from '../../tls_socket.js'

const NAMES = { [constants.ok]: 'OK', [constants.deny]: 'DENY', [constants.denysoft]: 'DENYSOFT' }
const verdict = ([code, msg]) => [NAMES[code] ?? 'none', [msg].flat().filter(Boolean).join(' ')].join(' ').trim()

async function with_servers(tc, scripts, run) {
    const servers = await Promise.all(
        scripts.map(async (script) => {
            const server = await scriptedServer(script ?? {})
            if (!script) await server.close()
            return server
        }),
    )
    const { connect } = tls_socket
    tc.mock.method(tls_socket, 'connect', (...args) => {
        const socket = connect(...args)
        time_out_stall(tc, socket, servers)
        return socket
    })
    try {
        const outcome = await run(servers)
        const deadline = Date.now() + 1000
        while (servers.some((s) => s.open) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
        return { ...outcome, servers, settled: servers.every((s) => !s.open) }
    } finally {
        await Promise.all(servers.map((s) => s.close()))
    }
}

const NO_ANSWER = [undefined, '(no answer)']

// resolves with what the hook passes to next(), and counts further calls
function call(hook, calls) {
    return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(NO_ANSWER), 1500)
        hook((...args) => {
            calls.count++
            clearTimeout(timer)
            resolve(args)
        })
    })
}

function make_connection(rcpts, size = 0) {
    const connection = fixtures.makeConnection({ withTxn: true })
    connection.server = { notes: {} }
    connection.local.host = 'haraka.test'
    const { transaction } = connection
    transaction.mail_from = new Address('<s@example.com>')
    transaction.rcpt_to = rcpts.map((user) => new Address(`<${user}@example.net>`))
    transaction.add_data(Buffer.from('Subject: test\r\n\r\nbody\r\n'))
    for (let left = size; left > 0; left -= 72) transaction.add_data(Buffer.from(`${'x'.repeat(70)}\r\n`))
    transaction.message_stream.add_line_end()
    return connection
}

function make_plugin(name, main) {
    const plugin = fixtures.makePlugin(name, { register: false })
    plugin.cfg = { main }
    plugin.tls_options = { rejectUnauthorized: false, no_tls_hosts: [], force_tls_hosts: [] }
    return plugin
}

export function forward(tc, script, { rcpts = ['a'], size, ca, ...cfg } = {}) {
    return with_servers(tc, [script], async ([{ port }]) => {
        const plugin = make_plugin('queue/smtp_forward', { host: '127.0.0.1', port, ...cfg })
        if (ca) plugin.tls_options.ca = ca
        const connection = make_connection(rcpts, size)
        const calls = { count: 0 }
        const result = await call((next) => plugin.queue_forward(next, connection), calls)
        return { outcome: verdict(result), calls }
    })
}

export function proxy(tc, script, { rcpts = ['a'], size, ca, ...cfg } = {}) {
    return with_servers(tc, [script], async ([{ port }]) => {
        const plugin = make_plugin('queue/smtp_proxy', { host: '127.0.0.1', port, enable_outbound: true, ...cfg })
        if (ca) plugin.tls_options.ca = ca
        const connection = make_connection(rcpts, size)
        const outcome = {}
        const calls = { count: 0 }
        const step = async (name, hook) => {
            const result = await call(hook, calls)
            outcome[name] = verdict(result)
            return ![constants.deny, constants.denysoft].includes(result[0]) && result !== NO_ANSWER
        }
        const run = async () => {
            if (!(await step('mail', (next) => plugin.hook_mail(next, connection)))) return
            for (const rcpt of connection.transaction.rcpt_to) {
                await step(`rcpt ${rcpt.user}`, (next) => plugin.hook_rcpt_ok(next, connection, rcpt))
            }
            if (!(await step('data', (next) => plugin.hook_data(next, connection)))) return
            await step('queue', (next) => plugin.hook_queue(next, connection))
        }
        await run()
        await call((next) => plugin.hook_disconnect(next, connection), { count: 0 })
        return { outcome, calls }
    })
}

export function authenticate(tc, scripts, { user = 'u@example.com', passwd = 'p', tls = 'none' } = {}) {
    return with_servers(tc, scripts, async (servers) => {
        const plugin = fixtures.makePlugin('auth/auth_proxy', { register: false })
        plugin.config = { get: () => ({ main: { tls } }) }
        const connection = make_connection(['a'])
        const calls = { count: 0 }
        const hosts = servers.map(({ port }) => `127.0.0.1:${port}`)
        const result = await call((next) => plugin.try_auth_proxy(connection, hosts, user, passwd, next), calls)
        const [ok, opts] = result
        return {
            outcome: result === NO_ANSWER ? 'no answer' : [ok, opts?.code].filter((v) => v !== undefined).join(' '),
            calls,
        }
    })
}
