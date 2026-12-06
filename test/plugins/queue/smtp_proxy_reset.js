'use strict'

const assert = require('node:assert/strict')
const net = require('node:net')
const { afterEach, beforeEach, describe, it } = require('node:test')

const constants = require('@haraka/constants')
const connection = require('../../../connection')
const Server = require('../../../server')
const plugins = require('../../../plugins')

constants.import(global)

function waitFor(fn, msg) {
    const deadline = Date.now() + 3000
    return new Promise((resolve, reject) => {
        function check() {
            if (fn()) return resolve()
            if (Date.now() > deadline) return reject(new Error(msg))
            setTimeout(check, 10)
        }
        check()
    })
}

function makeClient() {
    return {
        remoteAddress: '192.0.2.10',
        remotePort: 2525,
        localAddress: '198.51.100.1',
        localPort: 25,
        write: () => true,
        pause() {},
        resume() {},
        destroy() {},
        end() {},
    }
}

function makeServer() {
    return {
        notes: {},
        has_tls: false,
        address: () => ({ address: '198.51.100.1', port: 25 }),
    }
}

// a loopback SMTP server that answers every command and counts closed sessions
function startBackend() {
    return new Promise((resolve) => {
        const state = { commands: [], closed: 0, sockets: new Set() }
        const server = net.createServer((socket) => {
            state.sockets.add(socket)
            socket.on('close', () => {
                state.sockets.delete(socket)
                state.closed++
            })
            socket.on('error', () => {})
            socket.write('220 backend\r\n')
            let buf = ''
            socket.on('data', (data) => {
                buf += data.toString()
                let idx
                while ((idx = buf.indexOf('\r\n')) !== -1) {
                    const line = buf.slice(0, idx)
                    buf = buf.slice(idx + 2)
                    if (!line) continue
                    state.commands.push(line)
                    const cmd = line.split(/\s/)[0].toUpperCase()
                    if (cmd === 'EHLO' || cmd === 'HELO') socket.write('250-backend\r\n250 OK\r\n')
                    else if (cmd === 'DATA') socket.write('354 Go ahead\r\n')
                    else if (cmd !== 'QUIT') socket.write('250 OK\r\n')
                }
            })
        })
        server.listen(0, '127.0.0.1', () => {
            resolve({
                state,
                port: server.address().port,
                close: () => {
                    for (const socket of state.sockets) socket.destroy()
                    server.close()
                },
            })
        })
    })
}

describe('queue/smtp_proxy releases the backend when the transaction resets', () => {
    let backend, conn

    beforeEach(async () => {
        backend = await startBackend()
        plugins.registered_hooks = {}
        plugins.registered_plugins = {}
        plugins.load_plugin('queue/smtp_proxy')
        const plugin = plugins.registered_plugins['queue/smtp_proxy']
        plugin.cfg.main = { host: '127.0.0.1', port: backend.port, enable_outbound: true }
        plugin.tls_options = {}

        conn = connection.createConnection(makeClient(), makeServer(), Server.cfg)
        conn.cmd_ehlo('client.example')
        conn.cmd_mail('FROM:<sender@example.com>')
        await waitFor(
            () => backend.state.commands.some((line) => /^MAIL FROM:/i.test(line)),
            'backend did not receive MAIL FROM',
        )
        assert.equal(backend.state.closed, 0)
    })

    afterEach(() => backend.close())

    const resets = {
        EHLO: () => conn.cmd_ehlo('client.example'),
        HELO: () => conn.cmd_helo('client.example'),
        'a second MAIL': () => conn.cmd_mail('FROM:<sender2@example.com>'),
        'a rejection (reset_transaction)': () => conn.reset_transaction(),
    }

    for (const [name, reset] of Object.entries(resets)) {
        it(`on ${name}`, async () => {
            reset()
            await waitFor(() => backend.state.closed === 1, 'backend connection survived the reset')
        })
    }
})
