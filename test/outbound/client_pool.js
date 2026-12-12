import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'

import client_pool from '../../outbound/client_pool.js'
import tls_socket from '../../tls_socket.js'

const listen = (handler) =>
    new Promise((resolve) => {
        const server = net.createServer(handler)
        server.listen(0, '127.0.0.1', () => resolve(server))
    })

describe('outbound/client_pool', () => {
    describe('get_client against a real server', () => {
        let server

        before(async () => {
            server = await listen((s) => s.end())
        })

        after(() => new Promise((resolve) => server.close(resolve)))

        it('resolves with a connected socket that has no error or timeout listener', async () => {
            const socket = await client_pool.get_client({ exchange: '127.0.0.1', port: server.address().port })
            try {
                assert.match(socket.name, /^outbound::127\.0\.0\.1:\d+$/)
                assert.equal(socket.listenerCount('error'), 0)
                assert.equal(socket.listenerCount('timeout'), 0)
            } finally {
                client_pool.release_client(socket)
            }
        })

        it('rejects when the connection is refused', async () => {
            const closed = await listen(() => {})
            const { port } = closed.address()
            await new Promise((resolve) => closed.close(resolve))
            await assert.rejects(client_pool.get_client({ exchange: '127.0.0.1', port }), /ECONNREFUSED/)
        })
    })

    describe('get_client failures', () => {
        let orig_connect, socket

        beforeEach(() => {
            orig_connect = tls_socket.connect
            socket = new EventEmitter()
            Object.assign(socket, { setTimeout() {}, end() {}, destroy() {} })
            tls_socket.connect = () => socket
        })

        afterEach(() => {
            tls_socket.connect = orig_connect
        })

        it('refuses a callback', () => {
            assert.throws(() => client_pool.get_client({ exchange: '192.0.2.1', port: 25 }, () => {}), TypeError)
        })

        it('rejects on a connect timeout', async () => {
            const pending = client_pool.get_client({ exchange: '192.0.2.1', port: 25 })
            socket.emit('timeout')
            await assert.rejects(pending, /connection timed out to outbound::192\.0\.2\.1:25/)
        })

        it('joins the messages of an AggregateError', async () => {
            const pending = client_pool.get_client({ exchange: 'mx.example.com', port: 25 })
            socket.emit(
                'error',
                new AggregateError([new Error('connect ECONNREFUSED ::1'), new Error('connect ETIMEDOUT')]),
            )
            await assert.rejects(pending, { message: 'connect ECONNREFUSED ::1, connect ETIMEDOUT' })
        })
    })
})
