import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, it, before, after, afterEach } from 'node:test'

// Load outbound/index FIRST to avoid the circular-dependency boot-order issue.
import '../../outbound/index.js'
import client_pool from '../../outbound/client_pool.js'
import tls_socket from '../../tls_socket.js'

const getClient = (mx) =>
    client_pool.get_client(mx).then(
        (socket) => ({ err: null, socket }),
        (err) => ({ err: err.message, socket: null }),
    )

const listen = (server, ...args) => new Promise((resolve) => server.listen(...args, resolve))
const close = (server) => new Promise((resolve) => server.close(resolve))

describe('outbound/client_pool', () => {
    let server, peers, tmpDir

    before(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'haraka-client-pool-'))
    })

    after(() => fs.rm(tmpDir, { recursive: true, force: true }))

    function startServer(...listenArgs) {
        peers = []
        server = net.createServer((socket) => peers.push(socket))
        return listen(server, ...listenArgs)
    }

    afterEach(async () => {
        for (const peer of peers ?? []) peer.destroy()
        if (server?.listening) await close(server)
        server = peers = undefined
    })

    describe('get_client connects', () => {
        for (const { desc, skip, listenOn, mx, name } of [
            {
                desc: 'to host:port',
                listenOn: () => [0, '127.0.0.1'],
                mx: () => ({ exchange: '127.0.0.1', port: server.address().port }),
                name: () => `outbound::127.0.0.1:${server.address().port}`,
            },
            {
                desc: 'from a bind address',
                listenOn: () => [0, '127.0.0.1'],
                mx: () => ({ exchange: '127.0.0.1', port: server.address().port, bind: '127.0.0.1' }),
                name: () => `outbound::127.0.0.1:${server.address().port} from 127.0.0.1`,
            },
            {
                desc: 'to a unix socket path',
                skip: process.platform === 'win32' && 'Windows listens on named pipes',
                listenOn: () => [path.join(tmpDir, 'mx.sock')],
                mx: () => ({ path: path.join(tmpDir, 'mx.sock') }),
                name: () => `outbound::${path.join(tmpDir, 'mx.sock')}`,
            },
        ]) {
            it(desc, { skip }, async () => {
                await startServer(...listenOn())
                const { err, socket } = await getClient(mx())

                assert.equal(err, null)
                assert.equal(socket.name, name())
                assert.match(socket.__uuid, /^[0-9A-F-]{36}$/i)
                // the caller installs its own error and timeout handlers
                assert.equal(socket.listenerCount('error'), 0)
                assert.equal(socket.listenerCount('timeout'), 0)
                client_pool.release_client(socket)
            })
        }
    })

    it('get_client refuses a callback', () => {
        assert.throws(() => client_pool.get_client({ exchange: '192.0.2.1', port: 25 }, () => {}), TypeError)
    })

    it('get_client reports a refused connection', async () => {
        await startServer(0, '127.0.0.1')
        const { port } = server.address()
        await close(server)

        const { err, socket } = await getClient({ exchange: '127.0.0.1', port })
        assert.equal(socket, null)
        assert.match(err, /ECONNREFUSED/)
    })

    describe('get_client before connecting', () => {
        let origConnect, pending

        afterEach(() => {
            tls_socket.connect = origConnect
        })

        async function startPending() {
            await startServer(0, '127.0.0.1')
            origConnect = tls_socket.connect
            let socket
            tls_socket.connect = (args) => (socket = origConnect(args))
            const result = getClient({ exchange: '127.0.0.1', port: server.address().port })
            pending = { socket, result }
        }

        for (const { desc, err, want } of [
            { desc: 'an Error', err: new Error('boom'), want: 'boom' },
            {
                desc: 'an AggregateError without message',
                err: new AggregateError([new Error('ECONNREFUSED ::1'), new Error('ECONNREFUSED 127.0.0.1')]),
                want: 'ECONNREFUSED ::1, ECONNREFUSED 127.0.0.1',
            },
            { desc: 'a non-Error value', err: { code: 'EWEIRD' }, want: "{ code: 'EWEIRD' }" },
        ]) {
            it(`reports ${desc} as a string`, async () => {
                await startPending()
                pending.socket.emit('error', err)

                assert.deepEqual(await pending.result, { err: want, socket: null })
                assert.equal(pending.socket.listenerCount('connect'), 0)
            })
        }

        it('reports a connect timeout', async () => {
            await startPending()
            pending.socket.emit('timeout')

            const { err, socket } = await pending.result
            assert.equal(socket, null)
            assert.equal(err, `connection timed out to outbound::127.0.0.1:${server.address().port}`)
            assert.equal(pending.socket.listenerCount('connect'), 0)
        })
    })

    it('release_client closes the connection', async () => {
        await startServer(0, '127.0.0.1')
        const accepted = once(server, 'connection')
        const { socket } = await getClient({ exchange: '127.0.0.1', port: server.address().port })
        socket.on('data', () => {})
        const [peer] = await accepted

        client_pool.release_client(socket)
        assert.equal(socket.listenerCount('data'), 0)
        await once(peer, 'close')
    })
})
