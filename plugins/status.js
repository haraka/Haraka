/* global server */

import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import outbound from '../outbound/index.js'
import queuelib from '../outbound/queue.js'

export function register() {
    this.outbound = outbound
    this.queue_dir = queuelib.queue_dir
}

export const hook_capabilities = (next, connection) => {
    if (connection.remote.every_hop_local) {
        connection.capabilities.push('STATUS')
    }

    next()
}

export function hook_unrecognized_command(next, connection, params) {
    if (params[0] !== 'STATUS') return next()
    if (!connection.remote.every_hop_local) return next(DENY, 'STATUS not allowed remotely')

    this.run(params[1], (err, result) => {
        if (err) return next(DENY, err.message)

        connection.respond(211, result ? JSON.stringify(result) : 'null', () => next(OK))
    })
}

// cluster IPC carries JSON: an Error's message survives, the Error doesn't
const error_text = (err) => err?.message || String(err)

const is_queue_file = (file) => !!file && file !== '.' && file !== '..' && path.basename(file) === file

export function run(cmd, cb) {
    const [noun, verb, file] = cmd.split(' ')
    if (noun === 'QUEUE' && verb === 'DISCARD' && !is_queue_file(file)) {
        return cb(new Error('invalid queue file'))
    }

    if (server.cluster && !/^QUEUE LIST/.test(cmd)) {
        this.call_master(cmd, cb)
    } else {
        this.command_action(cmd, cb)
    }
}

export function command_action(cmd, cb) {
    const params = cmd.split(' ')

    switch (params.shift()) {
        case 'POOL':
            return this.pool_action(params, cb)
        case 'QUEUE':
            return this.queue_action(params, cb)
        default:
            cb(new Error('unknown STATUS command'))
    }
}

export function pool_action(params, cb) {
    switch (params.shift()) {
        case 'LIST':
            return this.pool_list(cb)
        default:
            cb(new Error('unknown POOL command'))
    }
}

export function queue_action(params, cb) {
    switch (params.shift()) {
        case 'LIST':
            return this.queue_list(cb)
        case 'STATS':
            return this.queue_stats(cb)
        case 'INSPECT':
            return this.queue_inspect(cb)
        case 'DISCARD':
            return this.queue_discard(params.shift(), cb)
        case 'PUSH':
            return this.queue_push(params.shift(), cb)
        default:
            cb(new Error('unknown QUEUE command'))
    }
}

export const pool_list = (cb) => {
    const result = {}

    if (server.notes.pool) {
        for (const name of Object.keys(server.notes.pool)) {
            const instance = server.notes.pool[name]

            result[name] = {
                inUse: instance.inUseObjectsCount(),
                size: instance.getPoolSize(),
            }
        }
    }

    cb(null, result)
}

export async function queue_list(cb) {
    try {
        const qlist = await this.outbound.list_queue()
        const result = []

        for (const todo of qlist) {
            result.push({
                file: todo.file,
                uuid: todo.uuid,
                queue_time: todo.queue_time,
                domain: todo.domain,
                from: todo.mail_from.toString(),
                to: todo.rcpt_to.map((r) => r.toString()),
            })
        }

        cb(null, result)
    } catch (err) {
        cb(err)
    }
}

export function queue_stats(cb) {
    cb(null, this.outbound.get_stats())
}

export function queue_inspect(cb) {
    const delivery_queue_items = this.outbound.delivery_queue.tasks
    const fail_queue_items = this.outbound.temp_fail_queue.queue

    cb(null, {
        delivery_queue: delivery_queue_items.map((hmail) => ({
            id: hmail.filename,
        })),
        temp_fail_queue: fail_queue_items.map((tqtimer) => ({
            id: tqtimer.id,
            fire_time: tqtimer.fire_time,
        })),
    })
}

export function queue_discard(file, cb) {
    if (!is_queue_file(file)) return cb(new Error('invalid queue file'))

    try {
        this.outbound.temp_fail_queue.discard(file)
    } catch {
        // ignore not found error
    }

    fs.unlink(path.join(this.queue_dir || '', file), () => {
        cb(null, 'OK')
    })
}

export function queue_push(file, cb) {
    const { queue } = this.outbound.temp_fail_queue

    for (let i = 0; i < queue.length; i++) {
        if (queue[i].id !== file) continue

        const item = queue.splice(i, 1)[0]
        item.cb()

        break
    }

    cb(null, 'OK')
}

// cluster IPC

const worker_timeout = 1000
// outlasts the master's wait for its workers
const master_timeout = 2 * worker_timeout

export function hook_init_master(next) {
    const plugin = this

    if (!server.cluster) return next()

    function message_handler(sender, msg) {
        if (msg.event !== 'status.request') return

        plugin.call_workers(msg, (err, response) => {
            if (err) {
                msg.error = error_text(err)
            } else {
                const valid = response.filter((el) => el != null)
                msg.result = plugin.merge_worker_responses(msg.params, valid)
            }
            msg.event = 'status.result'
            sender.send(msg)
        })
    }

    server.cluster.on('message', message_handler)
    next()
}

export function hook_init_child(next) {
    const self = this

    function message_handler(msg) {
        if (msg.event !== 'status.request') return

        self.command_action(msg.params, (err, result) => {
            msg.event = 'status.response'
            if (err) msg.error = error_text(err)
            else msg.result = result
            process.send(msg)
        })
    }

    process.on('message', message_handler)
    next()
}

export const call_master = (cmd, cb) => {
    const id = randomUUID()

    function message_handler(msg) {
        if (msg.event !== 'status.result') return
        if (msg.id !== id) return

        clearTimeout(timeout)
        process.removeListener('message', message_handler)
        if (msg.error !== undefined) return cb(new Error(msg.error))
        cb(null, msg.result)
    }

    const timeout = setTimeout(() => {
        process.removeListener('message', message_handler)
        cb(new Error('STATUS request timed out'))
    }, master_timeout)

    process.on('message', message_handler)
    process.send({ event: 'status.request', id, params: cmd })
}

// a command fails only when every worker fails: the others may already have acted on it
export function call_workers(cmd, cb) {
    Promise.allSettled(Object.values(server.cluster.workers).map((w) => this.call_worker(w, cmd))).then((r) => {
        const results = r.filter((s) => s.status === 'fulfilled').map((s) => s.value)
        if (r.length && !results.length) return cb(r[0].reason ?? new Error('every worker failed'))
        cb(null, results)
    })
}

// Merge per-worker responses into a single result matching non-cluster output shape.
export const merge_worker_responses = (params, results) => {
    const cmd = params.trim().split(/\s+/).slice(0, 2).join(' ').toUpperCase()

    switch (cmd) {
        case 'POOL LIST': {
            return Object.assign({}, ...results)
        }
        case 'QUEUE INSPECT': {
            const merged = { delivery_queue: [], temp_fail_queue: [] }
            for (const r of results) {
                if (!r) continue
                if (Array.isArray(r.delivery_queue)) merged.delivery_queue.push(...r.delivery_queue)
                if (Array.isArray(r.temp_fail_queue)) merged.temp_fail_queue.push(...r.temp_fail_queue)
            }
            return merged
        }
        case 'QUEUE STATS': {
            const totals = [0, 0, 0]
            for (const r of results) {
                if (!r) continue
                const parts = String(r).split('/')
                for (let i = 0; i < 3; i++) totals[i] += parseInt(parts[i] ?? 0, 10)
            }
            return totals.join('/')
        }
        default:
            return results
    }
}

// sends command to worker and then wait for response or timeout
export const call_worker = (worker, cmd) => {
    return new Promise((resolve, reject) => {
        let timeout

        function message_handler(sender, msg) {
            if (sender.id !== worker.id) return
            if (msg.event !== 'status.response') return
            if (msg.id !== cmd.id) return

            clearTimeout(timeout)
            server.cluster.removeListener('message', message_handler)

            if (msg.error !== undefined) reject(new Error(msg.error))
            else resolve(msg.result)
        }

        timeout = setTimeout(() => {
            server.cluster.removeListener('message', message_handler)
            resolve()
        }, worker_timeout)

        server.cluster.on('message', message_handler)
        worker.send(cmd)
    })
}
