import fs from 'node:fs/promises'
import path from 'node:path'

import { Address } from '@haraka/email-address'
import config from '@haraka/config'
import * as constants from '@haraka/constants'
import * as net_utils from '@haraka/net-utils'
import * as utils from '@haraka/utils'
import ResultStore from '@haraka/results'

import logger from '../logger.js'
import trans from '../transaction.js'
import plugins from '../plugins.js'
const FsyncWriteStream = utils.FsyncWriteStream

import obc from './config.js'
import queuelib from './queue.js'
import HMailItem from './hmail.js'
import TODOItem from './todo.js'
import _qfile from './qfile.js'

const outbound = {}

outbound.qfile = _qfile

const DOT = Buffer.from('.')
const CRLF = Buffer.from('\r\n')
const EMPTY = Buffer.alloc(0)

const smtp_ini = config.get('smtp.ini', {
    booleans: ['+headers.add_received'],
})

// queue.js and this module import each other (through hmail.js): read it when asked, not while loading
for (const q of ['temp_fail_queue', 'delivery_queue']) {
    Object.defineProperty(outbound, q, {
        enumerable: true,
        configurable: true,
        get: () => queuelib[q],
        // assigning replaces it here only, as assigning to a CommonJS export did
        set: (value) => {
            Object.defineProperty(outbound, q, { value, enumerable: true, writable: true })
        },
    })
}

outbound.name = 'outbound'
outbound.net_utils = net_utils
outbound.config = config

const qlfns = [
    'get_stats',
    'list_queue',
    'stat_queue',
    'scan_queue_pids',
    'flush_queue',
    'load_pid_queue',
    'ensure_queue_dir',
    'init_queue',
    'stats',
]
for (const n of qlfns) {
    outbound[n] = (...args) => queuelib[n](...args)
}

process.on('message', async (msg) => {
    if (!msg.event) return

    try {
        if (msg.event === 'outbound.load_pid_queue') {
            await outbound.load_pid_queue(msg.data)
            return
        }
        if (msg.event === 'outbound.flush_queue') {
            await outbound.flush_queue(msg.domain, process.pid)
            return
        }
        if (msg.event === 'outbound.shutdown') {
            logger.info(outbound, 'Shutting down temp fail queue')
            queuelib.temp_fail_queue.shutdown()
            return
        }
        // ignores the message
    } catch (err) {
        logger.error(outbound, err)
        return
    }
})

outbound.send_email = function (from, to, contents, next, options = {}) {
    const dot_stuffed = options.dot_stuffed ?? false
    const notes = options.notes ?? null
    const origin = options.origin ?? outbound
    next ??= (code, msg) => {
        if (code !== constants.ok) logger.error(`send_email failed: ${msg}`, origin)
    }

    logger.info('Sending email via params', origin)

    const transaction = trans.createTransaction(null, smtp_ini)

    logger.info(`Created transaction: ${transaction.uuid}`, origin)

    // Adding notes passed as parameter
    if (notes) transaction.notes = notes

    // set MAIL FROM address, and parse if it's not an Address object
    if (from instanceof Address) {
        transaction.mail_from = from
    } else {
        try {
            from = new Address(from)
        } catch (err) {
            return next(constants.deny, `Malformed from: ${err}`)
        }
        transaction.mail_from = from
    }

    // Make sure to is an array
    if (!Array.isArray(to)) to = [to]

    if (to.length === 0) {
        return next(constants.deny, 'No recipients for email')
    }

    // Set RCPT TO's, and parse each if it's not an Address object.
    for (let i = 0, l = to.length; i < l; i++) {
        if (!(to[i] instanceof Address)) {
            try {
                to[i] = new Address(to[i])
            } catch (err) {
                return next(constants.deny, `Malformed to address (${to[i]}): ${err}`)
            }
        }
    }

    transaction.rcpt_to = to

    let read
    if (typeof contents == 'string') {
        const writer = new ContentWriter(transaction, dot_stuffed)
        for (const line of contents.match(/[^\n]*\n|[^\n]+$/g) ?? []) writer.add(Buffer.from(line))
        writer.end()
    } else {
        // Assume a stream
        read = stream_line_reader(contents, transaction, dot_stuffed)
    }

    Promise.resolve(read)
        .then(() => transaction.end_data())
        .then(() => queue_sent_email(transaction, options, next))
        .catch((err) => next(constants.denysoft, `Error queueing the message: ${err}`))
}

function queue_sent_email(transaction, options, next) {
    // Removing Message-Id and/or Date is useful when resending mail from a quarantine.
    if (options.remove_msgid) {
        transaction.remove_header('Message-Id')
    }
    if (options.remove_date) {
        transaction.remove_header('Date')
    }

    outbound.send_trans_email(transaction, next)
}

// Contents without headers get the blank line that says so, or their first line would be
// taken for a header. An odd line before real headers, such as an mbox "From ", doesn't count.
class ContentWriter {
    #undecided = []

    constructor(transaction, dot_stuffed) {
        this.transaction = transaction
        this.dot_stuffed = dot_stuffed
    }

    add(line) {
        if (!this.#undecided) return add_queue_lines(this.transaction, line, this.dot_stuffed)

        this.#undecided.push(line)
        // add_queue_lines() breaks lines at a lone CR too
        const [head, after_blank] = line.toString('latin1', 0, 1000).split(/\r\r+(?=[^\r\n])/, 2)
        if (/(?:^|\r)[^\s:]+[ \t]*:/.test(head)) return this.#flush()
        const starts_blank = /^[\r\n]/.test(head)
        if (starts_blank && this.#undecided.length === 1) return this.#flush()
        if (starts_blank || after_blank !== undefined || this.#undecided.length >= 1000) this.end()
    }

    end() {
        if (!this.#undecided?.length) return
        this.transaction.add_data(CRLF)
        this.#flush()
    }

    #flush() {
        const lines = this.#undecided
        this.#undecided = null
        for (const line of lines) add_queue_lines(this.transaction, line, this.dot_stuffed)
    }
}

// hmail sends the queue file to the MX byte for byte, so each line must already be in
// wire form: dot-stuffed, and with a run of CRs before the LF collapsed, as connection.js
// does for DATA (Postfix strips them all and reads .<CR><CR><LF> as end-of-DATA).
// A peer that ends lines on a lone CR would read <CR>.<CRLF> as end-of-DATA, so any
// other CR is queued as the line break that peer would see. The text after it was not
// at a line start for the caller, so it is stuffed even when dot_stuffed is set.
function add_queue_lines(transaction, line, dot_stuffed) {
    let end = line.length
    if (line[end - 1] === 0x0a) end--
    while (end > 0 && line[end - 1] === 0x0d) end--
    const content = line.subarray(0, end)

    let start = 0
    for (let cr = content.indexOf(0x0d); cr !== -1; cr = content.indexOf(0x0d, start)) {
        transaction.add_data(wire_line(content.subarray(start, cr), dot_stuffed && start === 0))
        start = cr + 1
    }
    transaction.add_data(wire_line(content.subarray(start), dot_stuffed && start === 0))
}

function wire_line(text, already_stuffed) {
    const stuff = !already_stuffed && text[0] === 0x2e
    return Buffer.concat([stuff ? DOT : EMPTY, text, CRLF])
}

// Lines are split as bytes: decoding each chunk on its own would corrupt a UTF-8
// character split across chunks, and any 8-bit body that isn't UTF-8. Likewise a
// string chunk can end in half of a UTF-16 surrogate pair, which only encodes whole.
/** @returns {Promise<void>} resolves once stream is read into transaction */
async function stream_line_reader(stream, transaction, dot_stuffed) {
    const writer = new ContentWriter(transaction, dot_stuffed)
    let current_data = EMPTY
    let high_surrogate = ''

    function to_bytes(data) {
        if (!data.length) return EMPTY
        const pending = high_surrogate
        high_surrogate = ''
        if (typeof data !== 'string') return pending ? Buffer.concat([Buffer.from(pending), data]) : data

        data = pending + data
        const last = data.charCodeAt(data.length - 1)
        if (last >= 0xd800 && last <= 0xdbff) {
            high_surrogate = data.slice(-1)
            data = data.slice(0, -1)
        }
        return Buffer.from(data)
    }

    function process_data(data) {
        current_data = Buffer.concat([current_data, to_bytes(data)])
        let lf
        while ((lf = current_data.indexOf(0x0a)) !== -1) {
            writer.add(current_data.subarray(0, lf + 1))
            current_data = current_data.subarray(lf + 1)
        }
    }

    await new Promise((resolve, reject) => {
        stream.on('data', process_data)
        stream.once('end', resolve)
        stream.once('error', reject)
    })

    if (high_surrogate) current_data = Buffer.concat([current_data, Buffer.from(high_surrogate)])
    if (current_data.length) writer.add(current_data)
    writer.end()
}

function get_deliveries(transaction) {
    const deliveries = []

    if (obc.cfg.always_split) {
        logger.debug(outbound, 'always split')
        for (const rcpt of transaction.rcpt_to) {
            deliveries.push({ domain: rcpt.host, rcpts: [rcpt] })
        }
        return deliveries
    }

    const recips = Object.create(null)
    for (const rcpt of transaction.rcpt_to) {
        const domain = rcpt.host
        if (!recips[domain]) {
            recips[domain] = []
        }
        recips[domain].push(rcpt)
    }
    for (const domain of Object.keys(recips)) {
        deliveries.push({ domain, rcpts: recips[domain] })
    }
    return deliveries
}

outbound.send_trans_email = function (transaction, next) {
    // add potentially missing headers
    if (!transaction.header.get_all('Message-Id').length) {
        logger.info(outbound, 'Adding missing Message-Id header')
        transaction.add_header('Message-Id', `<${transaction.uuid}@${net_utils.get_primary_host_name()}>`)
    }
    // the value of a parsed header ends with a newline
    const has_empty_id = transaction.header.get('Message-Id')?.trim() === '<>'
    // a new Message-Id would break a signature that covers the old one
    const is_signed = ['DKIM-Signature', 'ARC-Message-Signature'].some((h) => transaction.header.get_all(h).length)
    if (has_empty_id && !is_signed) {
        logger.info(outbound, 'Replacing empty Message-Id header')
        transaction.remove_header('Message-Id')
        transaction.add_header('Message-Id', `<${transaction.uuid}@${net_utils.get_primary_host_name()}>`)
    }
    if (!transaction.header.get_all('Date').length) {
        logger.info(outbound, 'Adding missing Date header')
        transaction.add_header('Date', utils.date_to_str(new Date()))
    }

    if (obc.cfg.received_header !== 'disabled') {
        transaction.add_leading_header('Received', `(${obc.cfg.received_header}); ${utils.date_to_str(new Date())}`)
    }

    const connection = { transaction }

    logger.add_log_methods(connection)
    if (!transaction.results) {
        logger.debug(outbound, 'adding results store')
        transaction.results = new ResultStore(connection)
    }

    connection.pre_send_trans_email_respond = async () => {
        const deliveries = get_deliveries(transaction)
        const hmails = []
        const ok_paths = []

        let todo_index = 1

        // See haraka/Haraka#3551
        await new Promise((resolve) => setImmediate(resolve))

        try {
            for (const deliv of deliveries) {
                const todo = new TODOItem(deliv.domain, deliv.rcpts, transaction)
                todo.uuid = `${todo.uuid}.${todo_index}`
                todo_index++
                await this.process_delivery(ok_paths, todo, hmails)
            }
        } catch (err) {
            for (let i = 0, l = ok_paths.length; i < l; i++) {
                await fs.unlink(ok_paths[i]).catch(() => {})
            }
            transaction.results.add({ name: 'outbound' }, { err })
            if (next) next(constants.denysoft, err)
            return
        }

        for (const hmail of hmails) {
            queuelib.delivery_queue.push(hmail)
        }

        transaction.results.add({ name: 'outbound' }, { pass: 'queued' })
        if (next) next(constants.ok, `Message Queued (${transaction.uuid})`)
    }

    plugins.run_hooks('pre_send_trans_email', connection)
}

outbound.process_delivery = function (ok_paths, todo, hmails) {
    return new Promise((resolve, reject) => {
        logger.info(outbound, `Transaction delivery for domain: ${todo.domain}`)
        const fname = _qfile.name()
        const tmp_path = path.join(queuelib.queue_dir, `${_qfile.platformDOT}${fname}`)
        const ws = new FsyncWriteStream(tmp_path, {
            flags: constants.WRITE_EXCL,
        })

        ws.on('close', async () => {
            const dest_path = path.join(queuelib.queue_dir, fname)
            try {
                await fs.rename(tmp_path, dest_path)
                hmails.push(new HMailItem(fname, dest_path, todo.notes))
                ok_paths.push(dest_path)
                resolve()
            } catch (err) {
                logger.error(outbound, `Unable to rename tmp file: ${err}`)
                await fs.unlink(tmp_path).catch(() => {})
                reject('Queue error')
            }
        })

        ws.on('error', async (err) => {
            logger.error(outbound, `Unable to write queue file (${fname}): ${err}`)
            ws.destroy()
            await fs.unlink(tmp_path).catch(() => {})
            reject('Queueing failed')
        })

        this.build_todo(todo, ws).then(() => {
            todo.message_stream.pipe(ws, {
                dot_stuffed: false,
            })
        })
    })
}

/** @returns {Promise<void>} resolves when ws is ready for the message body */
outbound.build_todo = (todo, ws, ...rest) => {
    // a callback would never be called, so fail loudly for callback-style callers
    if (rest.length) throw new TypeError('build_todo() takes no callback; await it')
    const todo_str = `\n${JSON.stringify(todo, exclude_from_json, '\t')}\n`
    const todo_len = Buffer.byteLength(todo_str)

    const buf = Buffer.alloc(4 + todo_len)
    buf.writeUInt32BE(todo_len, 0)
    buf.write(todo_str, 4)

    if (ws.write(buf)) return Promise.resolve()
    return new Promise((resolve) => ws.once('drain', resolve))
}

// Replacer function to exclude items from the queue file header
function exclude_from_json(key, value) {
    switch (key) {
        case 'message_stream':
            return undefined
        default:
            return value
    }
}

// exported for testability
outbound.TODOItem = TODOItem

Object.defineProperty(outbound, 'HMailItem', { enumerable: true, get: () => HMailItem })

export default outbound
export { outbound as 'module.exports' }
