// smtp network server

import cluster from 'node:cluster'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

import config from '@haraka/config'
import * as constants from '@haraka/constants'
import { set_logger } from '@haraka/email-message'
import * as net_utils from '@haraka/net-utils'
import { endpoint, Endpoint } from '@haraka/net-utils'

import conn from './connection.js'
import logger from './logger.js'
import outbound from './outbound/index.js'
import plugins from './plugins.js'
import tls_socket from './tls_socket.js'

// express and ws are optional: they load only when the http listener is configured
const require = createRequire(import.meta.url)

const Server = {}
Server.logger = logger
Server.config = config
Server.plugins = plugins
Server.notes = {}

// Need these here so we can run hooks
logger.add_log_methods(Server, 'server')

const parser_logger = {}
logger.add_log_methods(parser_logger, 'email-message')
set_logger(parser_logger)

Server.listeners = []

Server.load_smtp_ini = () => {
    Server.cfg = Server.config.get(
        'smtp.ini',
        {
            booleans: ['-main.daemonize', '-main.graceful_shutdown'],
        },
        () => {
            Server.load_smtp_ini()
        },
    )

    if (Server.cfg.main.nodes === undefined) {
        Server.logwarn(`smtp.ini.nodes unset, using 1, see https://github.com/haraka/Haraka/wiki/Performance-Tuning`)
    }

    const defaults = {
        inactivity_timeout: 300,
        daemon_log_file: '/var/log/haraka.log',
        daemon_pid_file: '/var/run/haraka.pid',
        force_shutdown_timeout: 30,
        smtps_port: 465,
        nodes: 1,
    }

    for (const key in defaults) {
        if (Server.cfg.main[key] !== undefined) continue
        Server.cfg.main[key] = defaults[key]
    }
}

Server.load_http_ini = () => {
    Server.http = {}
    Server.http.cfg = Server.config.get('http.ini', () => {
        Server.load_http_ini()
    }).main
}

Server.load_connection_ini = () => {
    Server.connection = {}
    Server.connection.cfg = Server.config.get('connection.ini', {
        booleans: ['+haproxy.enabled'],
    })
}

Server.load_smtp_ini()
Server.load_http_ini()
Server.load_connection_ini()

Server.daemonize = function () {
    const c = this.cfg.main
    if (!c.daemonize) return

    if (!process.env.__daemon) {
        // Remove process.on('exit') listeners otherwise
        // we get a spurious 'Exiting' log entry.
        process.removeAllListeners('exit')
        Server.lognotice('Daemonizing...')

        const log_fd = fs.openSync(c.daemon_log_file, 'a')
        const child = spawn(process.execPath, process.argv.slice(1), {
            detached: true,
            stdio: ['ignore', log_fd, log_fd],
            env: { ...process.env, __daemon: '1' },
            cwd: process.cwd(),
        })
        child.unref()
        process.exit(0)
    }

    // We are the daemon from here on...
    try {
        fs.writeFileSync(c.daemon_pid_file, `${process.pid}\n`, { flag: 'wx' })
        process.on('exit', () => {
            try {
                fs.unlinkSync(c.daemon_pid_file)
            } catch {}
        })
    } catch (err) {
        Server.logerror(err.message)
        logger.dump_and_exit(1)
    }
}

Server.flushQueue = async (domain) => {
    if (!Server.cluster) {
        await outbound.flush_queue(domain)
        return
    }

    for (const id in cluster.workers) {
        cluster.workers[id].send({ event: 'outbound.flush_queue', domain })
    }
}

let graceful_in_progress = false
let shutdown_pending = null
// workers _graceful is replacing, and their replacements until those are ready: cluster_exit_listener doesn't
// respawn them, the other one of the two keeps their place
const replacing = new WeakSet()

Server.gracefulRestart = () => {
    Server._graceful()
}

Server.stopListeners = () => {
    Server.loginfo('Shutting down listeners')
    for (const l of Server.listeners) {
        l.close()
    }
    Server.listeners = []
}

Server.performShutdown = () => {
    if (Server.cfg.main.graceful_shutdown) {
        return Server.gracefulShutdown()
    }
    Server.loginfo('Shutting down.')
    process.exit(0)
}

Server.gracefulShutdown = () => {
    Server.stopListeners()
    Server._graceful(() => {
        // log();
        Server.loginfo('Failed to shutdown naturally. Exiting.')
        process.exit(0)
    })
}

Server._graceful = async (shutdown) => {
    if (!Server.cluster && shutdown) {
        for (const module of ['outbound', 'cfreader', 'plugins']) {
            process.emit('message', { event: `${module}.shutdown` })
        }
        const t = setTimeout(shutdown, Server.cfg.main.force_shutdown_timeout * 1000)
        return t.unref()
    }

    if (graceful_in_progress) {
        // dropping it would leave a container's SIGTERM to its orchestrator's SIGKILL
        if (shutdown && !shutdown_pending) {
            shutdown_pending = shutdown
            return Server.lognotice('Restart in progress - shutting down once its current workers are replaced')
        }
        Server.lognotice('Restart currently in progress - ignoring request')
        return
    }

    graceful_in_progress = true
    // TODO: Make these configurable
    const disconnect_timeout = 30
    const exit_timeout = 30
    // a replacement not listening by then is stuck, one listening without having announced it reports ready runs an
    // earlier version
    const ready_timeout = 60
    // when restarting, cluster_exit_listener keeps respawning crashed workers: it ignores the ones disconnected here
    if (shutdown) cluster.removeAllListeners('exit')

    // all workers but one are replaced at once, then the last one

    const worker_ids = Object.keys(cluster.workers)
    let limit = worker_ids.length - 1
    if (limit < 2) limit = 1

    const todo = []
    let replacement_failed = false

    for (const id of Object.keys(cluster.workers)) {
        todo.push(async () => {
            const worker = cluster.workers[id]
            // it died since the restart started (when restarting, cluster_exit_listener respawns it): cluster.workers
            // keeps it until the master has handled both its exit and the end of its channel
            if (!worker?.isConnected() || worker.isDead()) return
            if (!shutdown) {
                // the worker serves until its replacement is ready
                const newWorker = cluster.fork()
                replacing.add(worker).add(newWorker)
                let listening = false
                let announced = false
                newWorker.once('listening', () => (listening = true))
                const started = await new Promise((resolve) => {
                    const done = (ok) => {
                        clearTimeout(timer)
                        newWorker.off('message', onMessage)
                        resolve(ok)
                    }
                    const onMessage = (msg) => {
                        if (msg?.event === 'worker.starting') announced = true
                        if (msg?.event === 'worker.ready') done(true)
                    }
                    const timer = setTimeout(() => {
                        // its init_child hooks are running, each bounded by plugin_timeout
                        if (listening && announced) return
                        Server.logwarn(`Replacement of worker ${id} not ready after ${ready_timeout}s`)
                        if (listening) return done(true)
                        newWorker.off('message', onMessage)
                        newWorker.kill()
                    }, ready_timeout * 1000)
                    newWorker.on('message', onMessage)
                    newWorker.once('exit', () => done(false))
                })
                if (!started) {
                    Server.logcrit(`Replacement of worker ${id} exited before it was ready`)
                    replacing.delete(worker)
                    // it crashed while its replacement was starting
                    const { exitCode, signalCode } = worker.process
                    if (signalCode || exitCode > 0) respawn(worker)
                    // it isn't respawned: another worker loads the queue it may have written while listening
                    if (listening) {
                        const heir = Object.values(cluster.workers).find((w) => w.isConnected() && !w.isDead())
                        heir?.send({ event: 'outbound.load_pid_queue', data: newWorker.process.pid })
                    }
                    replacement_failed = true
                    return
                }
                replacing.delete(newWorker)
                Server.lognotice('Replacement worker online.')
                // queue files carry their worker's pid: a connected worker takes the old worker's over once it
                // has exited, so they aren't delivered twice. A later restart may have replaced the replacement
                const hand_over = () => {
                    const heir = [newWorker, ...Object.values(cluster.workers)].find((w) => w.isConnected())
                    heir?.send({ event: 'outbound.load_pid_queue', data: worker.process.pid })
                }
                if (worker.isDead()) hand_over()
                else worker.once('exit', hand_over)
                // it crashed while its replacement was starting, which took its place
                if (!worker.isConnected() || worker.isDead()) return
            }
            return new Promise((resolve) => {
                Server.lognotice(`Killing worker: ${id}`)
                for (const module of ['outbound', 'cfreader', 'plugins']) {
                    worker.send({ event: `${module}.shutdown` })
                }
                worker.disconnect()
                let disconnect_received = false
                let dead = false
                let exit_timer
                const disconnect_timer = setTimeout(() => {
                    if (!disconnect_received) {
                        Server.logcrit('Disconnect never received by worker. Killing.')
                        worker.kill()
                    }
                }, disconnect_timeout * 1000)

                // a worker exiting as soon as it disconnects can emit exit before
                // disconnect: a listener added on disconnect would miss it
                worker.once('exit', () => {
                    dead = true
                    clearTimeout(disconnect_timer)
                    clearTimeout(exit_timer)
                    if (shutdown) resolve()
                })

                worker.once('disconnect', () => {
                    clearTimeout(disconnect_timer)
                    disconnect_received = true
                    Server.lognotice('Disconnect complete')
                    if (dead) return
                    exit_timer = setTimeout(() => {
                        Server.logcrit(`Worker ${id} failed to shutdown. Killing.`)
                        worker.kill()
                    }, exit_timeout * 1000)
                })
                if (!shutdown) resolve()
            })
        })
    }

    // after a failed replacement, the workers left keep serving
    while (todo.length && !replacement_failed && !shutdown_pending) {
        // process batches of workers: invoke each queued thunk so we
        // actually await the worker shutdown promises (passing the bare
        // functions to Promise.all would resolve immediately).
        await Promise.all(todo.splice(0, limit).map((fn) => fn()))
    }

    if (shutdown) {
        Server.loginfo('Workers closed. Shutting down master process subsystems')
        for (const module of ['outbound', 'cfreader', 'plugins']) {
            process.emit('message', { event: `${module}.shutdown` })
        }
        const t2 = setTimeout(shutdown, Server.cfg.main.force_shutdown_timeout * 1000)
        return t2.unref()
    }
    graceful_in_progress = false
    const workers = JSON.stringify(Object.keys(cluster.workers))
    if (shutdown_pending) {
        const pending = shutdown_pending
        shutdown_pending = null
        Server.lognotice(`Reload stopped for shutdown, workers: ${workers}`)
        return Server._graceful(pending)
    }
    if (replacement_failed) return Server.logcrit(`Reload aborted, workers: ${workers}`)
    Server.lognotice(`Reload complete, workers: ${workers}`)
}

Server.sendToMaster = (command, params) => {
    // console.log("Send to master: ", command);
    if (Server.cluster) {
        if (Server.cluster.isMaster) {
            Server.receiveAsMaster(command, params)
        } else {
            process.send({ cmd: command, params })
        }
    } else {
        Server.receiveAsMaster(command, params)
    }
}

// INTERNALCMD and worker IPC name the method to run, so anything else on
// Server (setup and init internals, non-function properties) must be refused.
const MASTER_COMMANDS = new Set([
    'flushQueue',
    'gracefulRestart',
    'gracefulShutdown',
    'performShutdown',
    'stopListeners',
])

Server.receiveAsMaster = (command, params) => {
    if (!MASTER_COMMANDS.has(command)) {
        Server.logerror(`Invalid command: ${command}`)
        return
    }
    Server[command].apply(Server, params)
}

function messageHandler(worker, msg) {
    if (msg?.cmd) {
        Server.receiveAsMaster(msg.cmd, msg.params)
    }
}

Server.get_listen_addrs = (cfg, port) => {
    if (!port) port = 25
    Server.default_listen_addr = undefined
    let listeners = []
    if (cfg?.listen) {
        listeners = cfg.listen.split(/\s*,\s*/)
        if (listeners[0] === '') listeners = []
        // unparseable entries stay verbatim so listener setup can report them
        listeners = listeners.map((addr) => {
            try {
                return Endpoint.parse(addr, port).toString()
            } catch {
                return addr
            }
        })
    }
    if (cfg.port) {
        if (cfg.listen_host) {
            try {
                listeners.unshift(Endpoint.parse(cfg.listen_host, cfg.port).toString())
            } catch {
                listeners.unshift(`${cfg.listen_host}:${cfg.port}`)
            }
        } else {
            Server.default_listen_addr = `${new Endpoint({ host: '::0', port: cfg.port })}`
            listeners.unshift(Server.default_listen_addr)
        }
    }
    if (listeners.length) return listeners

    Server.default_listen_addr = `[::0]:${port}`
    listeners.push(Server.default_listen_addr)

    return listeners
}

Server.createServer = (params) => {
    const c = Server.cfg.main
    for (const key in params) {
        if (typeof params[key] === 'function') continue
        c[key] = params[key]
    }

    Server.notes = {}
    Server.plugins.server = Server
    Server.plugins.load_plugins()

    const inactivity_timeout = (c.inactivity_timeout || 300) * 1000

    if (!cluster || !c.nodes) {
        Server.daemonize(c)
        return Server.setup_smtp_listeners(Server.plugins, 'master', inactivity_timeout)
    }

    // Cluster
    Server.cluster = cluster

    // Cluster Workers
    if (!cluster.isMaster) {
        // a graceful restart then waits for this worker's worker.ready, from init_child_respond
        if (process.connected) process.send({ event: 'worker.starting' })
        return Server.setup_smtp_listeners(Server.plugins, 'child', inactivity_timeout)
    } else {
        // console.log("Setting up message handler");
        cluster.on('message', messageHandler)
    }

    // Cluster Master
    // We fork workers in init_master_respond so that plugins
    // can put handlers on cluster events before they are emitted.
    Server.plugins.run_hooks('init_master', Server)
}

// this fn exists solely for testing
Server.load_default_tls_config = () => {
    if (Server.config.root_path != tls_socket.config.root_path) {
        Server.loginfo(`resetting tls_config.config path to ${Server.config.root_path}`)
        tls_socket.config = tls_socket.config.module_config(path.dirname(Server.config.root_path))
    }
    return tls_socket.getSocketOpts('*')
}

Server.create_smtps_server = (opts, onConnect) => {
    let server
    const socket_tls_state = new Map()
    const proxyPrefix = Buffer.from('PROXY ')
    // Defensive cap while waiting for a PROXY v1 line before TLS starts.
    const proxyLineReadLimit = 512

    const tlsServer = tls.createServer(opts, (cleartext) => {
        const state_key = socket_tls_state_key(cleartext)
        const smtps_state = socket_tls_state.get(state_key)
        if (smtps_state) cleartext.haraka_smtps = smtps_state
        socket_tls_state.delete(state_key)

        onConnect(cleartext)
    })

    function close_with_proxy_error(socket, timer, msg) {
        clearTimeout(timer)
        socket.removeAllListeners('data')
        socket.end(`421 ${msg}\r\n`, () => {
            socket.destroy()
        })
    }

    function socket_tls_state_key(socket) {
        return JSON.stringify([socket.remoteAddress, socket.remotePort, socket.localAddress, socket.localPort])
    }

    function start_tls(socket, proxy, peer_allowed) {
        if (proxy || peer_allowed) {
            const smtps_state = { peer_allowed }
            if (proxy) {
                smtps_state.proxy = {
                    ...proxy,
                    proxy_ip: net_utils.normalize_ip(socket.remoteAddress) || socket.remoteAddress,
                }
            }
            socket_tls_state.set(socket_tls_state_key(socket), smtps_state)
        }

        tlsServer.emit('connection', socket)
    }

    tlsServer.on('tlsClientError', (err, cleartext) => {
        if (cleartext) socket_tls_state.delete(socket_tls_state_key(cleartext))
        server.emit('tlsClientError', err, cleartext)
    })

    tlsServer.on('secureConnection', (cleartext) => {
        server.emit('secureConnection', cleartext)
    })

    function starts_with_proxy_prefix(data) {
        if (!data.length) return true
        if (data.length > proxyPrefix.length) return data.subarray(0, proxyPrefix.length).equals(proxyPrefix)

        return proxyPrefix.subarray(0, data.length).equals(data)
    }

    function start_tls_with_buffer(socket, data, proxy, peer_allowed) {
        // Preserve bytes already read by the PROXY pre-parser, then hand the
        // paused socket to TLS before letting it read again.
        socket.pause()
        if (data?.length) socket.unshift(data)
        setImmediate(() => {
            start_tls(socket, proxy, peer_allowed)
            socket.resume()
        })
    }

    server = net.createServer((socket) => {
        const remote_ip = net_utils.normalize_ip(socket.remoteAddress) || socket.remoteAddress

        if (!net_utils.is_haproxy_allowed(remote_ip)) {
            start_tls(socket)
            return
        }

        let current_data = null
        const proxy_timer = setTimeout(() => {
            close_with_proxy_error(socket, proxy_timer, 'PROXY timeout')
        }, 30 * 1000)

        function cleanup() {
            clearTimeout(proxy_timer)
            // Stop flowing before removing the pre-parser listener so TLS bytes
            // cannot arrive between listener removal and TLS attachment.
            socket.pause()
            socket.removeListener('data', on_data)
            socket.removeListener('close', cleanup)
            socket.removeListener('error', cleanup)
        }

        function on_data(data) {
            current_data = current_data ? Buffer.concat([current_data, data]) : data

            if (!starts_with_proxy_prefix(current_data)) {
                cleanup()
                start_tls_with_buffer(socket, current_data, null, true)
                return
            }

            const offset = current_data.indexOf(0x0a)
            if (offset === -1) {
                if (current_data.length > proxyLineReadLimit) {
                    close_with_proxy_error(socket, proxy_timer, 'Invalid PROXY format')
                }
                return
            }
            if (offset > proxyLineReadLimit) {
                close_with_proxy_error(socket, proxy_timer, 'Invalid PROXY format')
                return
            }

            cleanup()

            const proxy = net_utils.parse_proxy_line(current_data.slice(0, offset + 1))
            if (!proxy) {
                close_with_proxy_error(socket, proxy_timer, 'Invalid PROXY format')
                return
            }

            const rest = current_data.slice(offset + 1)
            start_tls_with_buffer(socket, rest, proxy, true)
        }

        socket.once('close', cleanup)
        socket.once('error', cleanup)
        socket.on('data', on_data)
    })

    server.tlsServer = tlsServer

    return server
}

Server.get_smtp_server = async (ep, inactivity_timeout) => {
    let server

    function onConnect(client) {
        client.setTimeout(inactivity_timeout)
        const connection = conn.createConnection(client, server, Server.cfg)

        if (server.has_tls) {
            // null once the socket is destroyed, e.g. by setupClient when the peer already left
            const cipher = client.getCipher()
            if (!cipher) return client.destroy()
            cipher.version = client.getProtocol() // replace min with actual

            connection.setTLS({
                cipher,
                verified: client.authorized,
                verifyError: client.authorizationError,
                peerCertificate: client.getPeerCertificate(),
            })
        }

        if (client.haraka_smtps?.proxy) connection.apply_proxy(client.haraka_smtps.proxy)
    }

    if (ep.port === parseInt(Server.cfg.main.smtps_port, 10)) {
        Server.loginfo('getting SocketOpts for SMTPS server')
        const opts = await tls_socket.getSocketOpts('*')
        Server.loginfo(`Creating TLS server on ${ep}`)

        opts.rejectUnauthorized = tls_socket.get_rejectUnauthorized(
            opts.rejectUnauthorized,
            ep.port,
            tls_socket.cfg.main.requireAuthorized,
        )

        server = Server.connection.cfg.haproxy.enabled
            ? Server.create_smtps_server(opts, onConnect)
            : tls.createServer(opts, onConnect)
        const tls_event_server = server.tlsServer || server
        tls_socket.addOCSP(tls_event_server)
        server.has_tls = true
        tls_event_server.on('resumeSession', (id, rsDone) => {
            Server.loginfo('client requested TLS resumeSession')
            rsDone(null, null)
        })
        Server.listeners.push(server)
        return server
    } else {
        server = tls_socket.createServer(onConnect)
        server.has_tls = false
        await tls_socket.getSocketOpts('*')
        Server.listeners.push(server)
        return server
    }
}

Server.setup_smtp_listeners = async (plugins2, type, inactivity_timeout) => {
    const errors = []

    for (const [, ifObj] of Object.entries(os.networkInterfaces())) {
        for (const addr of ifObj) {
            if (addr.family === 'IPv6') {
                if (!Server.notes.IPv6) Server.notes.IPv6 = true
            } else if (addr.family === 'IPv4') {
                if (!Server.notes.IPv4) Server.notes.IPv4 = true
            } else {
                console.error(addr)
            }
        }
    }

    for (const listen_address of Server.get_listen_addrs(Server.cfg.main)) {
        let ep
        try {
            ep = Endpoint.parse(listen_address, 25)
        } catch (err) {
            Server.logerror(`Invalid "listen" format in smtp.ini: ${err.message}`)
            continue
        }

        const server = await Server.get_smtp_server(ep, inactivity_timeout)
        if (!server) continue

        server.notes = Server.notes
        if (Server.cluster) server.cluster = Server.cluster

        server
            .on('listening', function () {
                const addr = this.address()
                Server.lognotice(`Listening on ${endpoint(addr)}`)
            })
            .on('close', () => {
                Server.loginfo(`Listener ${ep} stopped`)
            })

        try {
            await Server.bind_smtp_listener(ep, server)
            server.on('error', (e) => Server.logerror(e))
        } catch (e) {
            errors.push(e)
        }
    }

    if (errors.length) {
        for (const e of errors) {
            Server.logerror(`Failed to setup listeners: ${e.message}`)
        }
        return logger.dump_and_exit(-1)
    }
    Server.listening()
    plugins2.run_hooks(`init_${type}`, Server)
}

Server.bind_smtp_listener = async (ep, server) => {
    try {
        await ep.bind(server, { backlog: 0 })
    } catch (e) {
        // An explicitly configured IPv6 listener the OS can't serve is a config
        // error; only the implicit [::0] default falls back to IPv4.
        if (e.code !== 'EAFNOSUPPORT' || `${ep}` !== Server.default_listen_addr) throw e
        Server.logwarn(`IPv6 not supported, falling back to 0.0.0.0:${ep.port}`)
        await new Endpoint({ host: '0.0.0.0', port: ep.port }).bind(server, { backlog: 0 })
    }
}

Server.setup_http_listeners = async () => {
    if (!Server.http?.cfg?.listen) return

    const listeners = Server.get_listen_addrs(Server.http.cfg, 80)
    if (!listeners.length) return

    try {
        Server.http.express = require('express')
        Server.loginfo('express loaded at Server.http.express')
    } catch {
        Server.logerror('express failed to load. No http server. Install express with: npm install -g express')
        return
    }

    const app = Server.http.express()
    Server.http.app = app
    Server.loginfo('express app is at Server.http.app')

    let bound = 0
    for (const listen_address of listeners) {
        let ep
        try {
            ep = Endpoint.parse(listen_address, 80)
        } catch (err) {
            Server.logerror(`Invalid format for listen in http.ini: ${err.message}`)
            continue
        }

        let server
        if (443 == ep.port) {
            const tlsOpts = { ...tls_socket.certsByHost['*'] }
            tlsOpts.requestCert = false // not appropriate for HTTPS
            server = https.createServer(tlsOpts, app)
        } else {
            server = http.createServer(app)
        }

        server.on('listening', function () {
            Server.lognotice(`Listening on ${endpoint(this.address())}`)
        })

        try {
            await ep.bind(server, { backlog: 0 })
        } catch (e) {
            Server.logerror(`Failed to listen on ${ep}: ${e.message}`)
            continue
        }

        bound++
        Server.http.server = server
        Server.listeners.push(server)
        server.on('error', (e) => {
            Server.logerror(e)
        })
    }

    if (!bound) {
        Server.logerror('No http listeners bound, skipping init_http')
        return
    }

    Server.plugins.run_hooks('init_http', Server)
    app.use(Server.http.express.static(Server.get_http_docroot()))
    app.use(Server.handle404)
}

Server.init_master_respond = async (retval, msg) => {
    if (!(retval === constants.ok || retval === constants.cont)) {
        Server.logerror(`init_master returned error${msg ? `: ${msg}` : ''}`)
        return logger.dump_and_exit(1)
    }

    const c = Server.cfg.main
    Server.ready = 1

    // Load the queue if we're just one process
    if (!(cluster && c.nodes)) {
        try {
            await outbound.init_queue()
        } catch {
            Server.logcrit('Loading queue failed. Shutting down.')
            return logger.dump_and_exit(1)
        }
        Server.setup_http_listeners()
        return
    }

    // Running under cluster, fork children here, so that
    // cluster events can be registered in init_master hooks.
    try {
        const pids = await outbound.scan_queue_pids()
        Server.daemonize()
        // a message sent to a worker that just died fails with an 'error' event, which would crash the master
        cluster.on('fork', (worker) => {
            worker.on('error', (err) => Server.logerror(`worker ${worker.id}: ${err.message}`))
        })
        // Fork workers
        const workers = c.nodes === 'cpus' ? os.cpus().length : c.nodes
        const new_workers = []
        for (let i = 0; i < workers; i++) {
            new_workers.push(cluster.fork({ CLUSTER_MASTER_PID: process.pid }))
        }
        for (let j = 0; j < pids.length; j++) {
            new_workers[j % new_workers.length].send({
                event: 'outbound.load_pid_queue',
                data: pids[j],
            })
        }
        cluster.on('online', (worker) => {
            Server.lognotice('worker started', {
                worker: worker.id,
                pid: worker.process.pid,
            })
        })
        cluster.on('listening', (worker, address) => {
            Server.lognotice(`worker ${worker.id} listening on ${endpoint(address)}`)
        })
        cluster.on('exit', cluster_exit_listener)
    } catch {
        Server.logcrit('Scanning queue failed. Shutting down.')
        logger.dump_and_exit(1)
    }
}

function cluster_exit_listener(worker, code, signal) {
    if (signal) {
        Server.lognotice(`worker ${worker.id} killed by signal ${signal}`)
    } else if (code !== 0) {
        Server.lognotice(`worker ${worker.id} exited with error code: ${code}`)
    }
    // _graceful is replacing or shutting down this worker
    if (worker.exitedAfterDisconnect) return
    if (replacing.has(worker)) return
    if (signal || code !== 0) respawn(worker)
}

function respawn(worker) {
    const new_worker = cluster.fork({
        CLUSTER_MASTER_PID: process.pid,
    })
    new_worker.send({
        event: 'outbound.load_pid_queue',
        data: worker.process.pid,
    })
}

Server.init_child_respond = async (retval, msg) => {
    switch (retval) {
        case constants.ok:
        case constants.cont:
            await Server.setup_http_listeners()
            // a graceful restart stops the worker this one replaces once it's ready
            if (cluster.isWorker && process.connected) process.send({ event: 'worker.ready' })
            return
    }

    const pid = process.env.CLUSTER_MASTER_PID
    Server.logerror(`init_child returned error ${msg ? `: ${msg}` : ''}`)
    try {
        if (pid) {
            process.kill(pid)
            Server.logerror(`Killing master (pid=${pid})`)
        }
    } catch {
        Server.logerror('Terminating child')
    }
    logger.dump_and_exit(1)
}

Server.listening = () => {
    const c = Server.cfg.main

    // Drop privileges
    if (c.group) {
        Server.lognotice(`Switching from current gid: ${process.getgid()}`)
        process.setgid(c.group)
        Server.lognotice(`New gid: ${process.getgid()}`)
        // unix sockets were created as root: give them to the group, so a mode like 660 lets it in
        for (const addr of Server.listeners.map((l) => l.address())) {
            if (typeof addr === 'string') fs.chownSync(addr, -1, process.getgid())
        }
    }
    if (c.user) {
        Server.lognotice(`Switching from current uid: ${process.getuid()}`)
        // setuid keeps the supplementary groups: drop root's
        if (process.getuid() === 0) process.setgroups([])
        process.setuid(c.user)
        Server.lognotice(`New uid: ${process.getuid()}`)
    }

    Server.ready = 1
}

Server.init_http_respond = () => {
    Server.loginfo('init_http_respond')

    let WebSocketServer
    try {
        WebSocketServer = require('ws').Server
    } catch {
        Server.logerror(`unable to load ws.\n  did you: npm install -g ws?`)
        return
    }

    if (!WebSocketServer) {
        Server.logerror('ws failed to load')
        return
    }

    Server.http.wss = new WebSocketServer({ server: Server.http.server })
    Server.loginfo('Server.http.wss loaded')

    Server.plugins.run_hooks('init_wss', Server)
}

Server.init_wss_respond = () => {
    Server.loginfo('init_wss_respond')
}

Server.get_http_docroot = () => {
    if (Server.http.cfg.docroot) return Server.http.cfg.docroot

    Server.http.cfg.docroot = path.join(process.env.HARAKA || import.meta.dirname, 'http', 'html')
    Server.loginfo(`using html docroot: ${Server.http.cfg.docroot}`)
    return Server.http.cfg.docroot
}

Server.handle404 = (req, res) => {
    // abandon all hope, serve up a 404
    const docroot = Server.get_http_docroot()

    // respond with html page
    if (req.accepts('html')) {
        res.status(404).sendFile('404.html', { root: docroot })
        return
    }

    // respond with json
    if (req.accepts('json')) {
        res.status(404).send({ err: 'Not found' })
        return
    }

    res.status(404).send('Not found!')
}

export default Server
export { Server as 'module.exports' }
