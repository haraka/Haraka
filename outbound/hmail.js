import events from 'node:events'
import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import dns from 'node:dns'
import net from 'node:net'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import { Address } from '@haraka/email-address'
import config from '@haraka/config'
import * as constants from '@haraka/constants'
import DSN from '@haraka/dsn'
import * as message from '@haraka/email-message'
import libqp from 'libqp'
import * as net_utils from '@haraka/net-utils'
import Notes from '@haraka/notes'
import * as utils from '@haraka/utils'

import logger from '../logger.js'
import plugins from '../plugins.js'

import client_pool from './client_pool.js'
import { Conversation, SessionError } from './conversation.js'
import _qfile from './qfile.js'
import outbound from './index.js'
import queuelib from './queue.js'
import tls_socket from '../tls_socket.js'
import obc from './config.js'
import obtls from './tls.js'
import { Wire } from './wire.js'

const FsyncWriteStream = utils.FsyncWriteStream

/////////////////////////////////////////////////////////////////////////////
// HMailItem - encapsulates an individual outbound mail item

function dummy_func() {}

const preferred_family = { v4: net.isIPv4, v6: net.isIPv6 }

// Equal priorities are adjacent and already in delivery order, so only reorder within each run.
function prefer_family(mxlist, is_preferred) {
    const rank = (mx) => (net.isIP(mx.exchange) && !is_preferred(mx.exchange) ? 1 : 0)
    const by_family = (a, b) => rank(a) - rank(b)
    const ordered = []
    let run = []
    for (const mx of mxlist) {
        if (run.length && run[0].priority !== mx.priority) {
            ordered.push(...run.toSorted(by_family))
            run = []
        }
        run.push(mx)
    }
    ordered.push(...run.toSorted(by_family))
    return ordered
}

// Values interpolated into a bounce template come from the message being
// bounced, so they must not be able to start a new header or body line.
function single_line(val) {
    return utils.sanitize(String(val ?? ''), { replacement: ' ' }).trim()
}

// RFC 3464 §2.3.4: Status is mandatory. Its class follows Action, so that a
// message Haraka gave up on isn't reported as a temporary failure.
function status_for(action, status) {
    const status_class = { failed: 5, delayed: 4, delivered: 2 }[action]
    if (!status_class) return status
    return status ? `${status}`.replace(/^\d/, status_class) : `${status_class}.0.0`
}

// a bounce reports the attempt that failed, not the reply to an earlier one
function forget_reply(rcpt) {
    for (const key of ['reason', ...Object.keys(rcpt).filter((k) => k.startsWith('dsn_'))]) rcpt[key] = undefined
}

function set_reply_dsn(rcpt, fate, reply, mx) {
    const { code, extc, text } = reply
    forget_reply(rcpt)
    rcpt.reason = `${reply}`
    rcpt.dsn_action = fate === 'bounced' ? 'failed' : 'delayed'
    rcpt.dsn_smtp_code = code
    rcpt.dsn_smtp_extc = extc
    // a DSN with a 2.x.x status reports success (RFC 3463 §2)
    rcpt.dsn_status = extc?.startsWith('2') ? '4.5.0' : extc
    rcpt.dsn_smtp_response = text
    rcpt.dsn_remote_mta = mx.exchange
}

function has_non_ascii(string) {
    return [...string].some((char) => char.charCodeAt(0) > 127)
}

// RFC 2046 §4.1.2: label text with the lowest common denominator charset.
// Non-ASCII text is quoted-printable because a bounce is composed before we
// know whether the receiving MX offers 8BITMIME, and we can't downgrade later.
function text_part(type, lines) {
    const body = lines.map((line) => `${line}\r\n`).join('')
    if (!has_non_ascii(body)) return `Content-Type: ${type}; charset=us-ascii\r\n\r\n${body}`
    const qp = libqp.wrap(libqp.encode(Buffer.from(body)), 76)
    return `Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${qp}`
}

class HMailItem extends events.EventEmitter {
    constructor(filename, filePath, notes) {
        super()

        const parts = _qfile.parts(filename)
        if (!parts) throw new Error(`Bad filename: ${filename}`)

        this.cfg = obc.cfg
        this.obtls = obtls
        this.name = 'outbound'
        this.path = filePath
        this.filename = filename
        this.next_process = parts.next_attempt
        this.num_failures = parts.attempts
        this.pid = parts.pid
        this.notes = notes || new Notes()
        this.todo = null
        this.file_size = 0
        this.next_cb = dummy_func
        this.bounce_error = null
        this.hook = null
        this.mx_errors = []
        this.unsplit = []
        this.size_file()
    }

    data_stream() {
        return createReadStream(this.path, {
            start: this.data_start,
            end: this.file_size,
        })
    }

    async size_file() {
        try {
            const stats = await fs.stat(this.path)
            if (stats.size === 0) {
                this.logerror(`Error reading queue file ${this.filename}: zero bytes`)
                this.emit('error', `Error reading queue file ${this.filename}: zero bytes`)
                return
            }

            this.file_size = stats.size
            this.read_todo()
        } catch (err) {
            // The file is unreadable (deleted, permissions, I/O error) and this.todo
            // is still null, so there is no sender to bounce to. Release the queue slot.
            const errMsg = `Error obtaining file size: ${err}`
            this.logerror(errMsg)
            this.emit('unreadable', errMsg, err)
            this.free_slot()
        }
    }

    async read_todo() {
        try {
            const bytes = await this._stream_bytes_from(this.path, { start: 0, end: 3 })

            const todo_len = bytes.readUInt32BE(0)
            this.logdebug(`todo header length: ${todo_len}`)
            this.data_start = todo_len + 4

            const todo_bytes = await this._stream_bytes_from(this.path, { start: 4, end: todo_len + 3 })
            if (todo_bytes.length !== todo_len) {
                const wrongLength = `Didn't find right amount of data in todo: ${this.path}`
                this.logcrit(wrongLength)
                try {
                    await fs.rename(this.path, path.join(queuelib.queue_dir, `error.${this.filename}`))
                } catch (renameErr) {
                    this.logerror(`Failed to move corrupt todo file ${this.path} to error queue: ${renameErr}`)
                }
                this.emit('error', wrongLength) // Note nothing picks this up yet
                return
            }

            // we read everything
            const todo_json = todo_bytes.toString().trim()
            const last_char = todo_json.charAt(todo_json.length - 1)
            if (last_char !== '}') {
                this.emit('error', `invalid todo header end char: ${last_char} at pos ${todo_len} of ${this.filename}`)
                return
            }
            this.set_todo(todo_json)
            this.emit('ready')
        } catch (err) {
            const errMsg = `Error reading queue file ${this.filename}: ${err}`
            this.logerror(errMsg)
            // the queue loader leaves the file for the next start
            if (this.emit('unreadable', errMsg, err)) return
            this.temp_fail(errMsg)
        }
    }

    set_todo(json) {
        const todo = JSON.parse(json)
        todo.mail_from = new Address(todo.mail_from)
        todo.rcpt_to = todo.rcpt_to.map((a) => new Address(a))
        todo.notes = new Notes(todo.notes)
        this.todo = todo
    }

    _stream_bytes_from(file_path, opts) {
        return new Promise((resolve, reject) => {
            if (opts.encoding !== undefined) {
                // passing an encoding to fs.createReadStream will change the type of data returned
                // ex: instead of returning a buffer, it may return a String, which will cause
                // Buffer.concat to barf. There's a reason this function has 'bytes' in the name
                reject(new Error('Thar be dragons here! Encode/decode on the result of this function'))
                return
            }
            const stream = createReadStream(file_path, opts)
            stream.on('error', reject)

            let raw_bytes = Buffer.alloc(0)
            stream.on('data', (data) => {
                raw_bytes = Buffer.concat([raw_bytes, data])
            })

            stream.on('end', () => {
                resolve(raw_bytes)
            })
        })
    }

    send() {
        if (obc.cfg.disabled) {
            // try again in 1 second if delivery is disabled
            this.logdebug('delivery disabled temporarily. Retrying in 1s.')
            setTimeout(() => {
                this.send()
            }, 1000)
            return
        }

        if (!this.todo) {
            this.once('ready', () => {
                this._send()
            })
        } else {
            this._send()
        }
    }

    _send() {
        for (const rcpt of this.todo.rcpt_to) forget_reply(rcpt)
        plugins.run_hooks('send_email', this)
    }

    send_email_respond(retval, delay_seconds) {
        if (retval === constants.delay) {
            // Try again in 'delay' seconds.
            this.logdebug(`Delivery of this email delayed for ${delay_seconds} seconds`)
            this.retry_in(delay_seconds * 1000)
        } else {
            this.logdebug(`Sending mail: ${this.filename}`)
            this.find_route()
        }
    }

    find_route() {
        // read-only, as v4's Destination: a plugin changes it by answering next(OK, changes)
        this.route = Object.freeze({ domain: this.todo.domain, transport: 'smtp', relay: null })
        plugins.run_hooks('route', this, this.route)
    }

    route_respond(retval, msg) {
        switch (retval) {
            case constants.ok:
                if (msg && typeof msg === 'object') this.route = Object.freeze({ ...this.route, ...msg })
                break
            case constants.deny:
                this.logwarn(`route plugin returned DENY: ${msg}`)
                for (const rcpt of this.todo.rcpt_to) {
                    this.extend_rcpt_with_dsn(rcpt, DSN.addr_bad_dest_system(`No route for ${this.todo.domain}`))
                }
                return this.bounce(`No route for ${this.todo.domain}`)
            case constants.denysoft:
                this.logwarn(`route plugin returned DENYSOFT: ${msg}`)
                for (const rcpt of this.todo.rcpt_to) {
                    this.extend_rcpt_with_dsn(
                        rcpt,
                        DSN.addr_bad_dest_system(`Temporary routing error for ${this.todo.domain}`, 450),
                    )
                }
                return this.temp_fail(`Temporary routing error for ${this.todo.domain}`)
        }

        const { relay } = this.route
        if (!relay) return this.get_mx()
        let mx
        try {
            // anything get_mx answers with: a URL, host[:port], an MX, or { host, port, path, ...MX options }
            mx = new net_utils.HarakaMx(
                typeof relay === 'string' ? relay : { ...relay, exchange: relay.host ?? relay.exchange },
            )
        } catch (err) {
            this.logerror(`route relay for ${this.todo.domain}: ${err.message}`)
        }
        if (!mx?.exchange && !mx?.path) {
            this.logerror(`route relay for ${this.todo.domain} has no host or path`)
            return this.temp_fail(`Invalid route for ${this.todo.domain}`)
        }
        // toUrl masks the password
        this.logdebug(`route: ${this.todo.domain} => ${mx.toUrl()}`)
        this.found_mx([mx])
    }

    get route_domain() {
        return this.route?.domain ?? this.todo.domain
    }

    get_mx() {
        plugins.run_hooks('get_mx', this, this.route_domain)
    }

    async get_mx_respond(retval, mx) {
        switch (retval) {
            case constants.ok: {
                this.logdebug(`MX from Plugin: ${this.route_domain} => 0 ${JSON.stringify(mx)}`)
                let mx_list
                if (Array.isArray(mx)) {
                    mx_list = mx.map((m) => new net_utils.HarakaMx(m))
                } else {
                    mx_list = [new net_utils.HarakaMx(mx)]
                }
                return this.found_mx(mx_list)
            }
            case constants.deny:
                this.logwarn(`get_mx plugin returned DENY: ${mx}`)
                for (const rcpt of this.todo.rcpt_to) {
                    this.extend_rcpt_with_dsn(rcpt, DSN.addr_bad_dest_system(`No MX for ${this.route_domain}`))
                }
                return this.bounce(`No MX for ${this.route_domain}`)
            case constants.denysoft:
                this.logwarn(`get_mx plugin returned DENYSOFT: ${mx}`)
                for (const rcpt of this.todo.rcpt_to) {
                    this.extend_rcpt_with_dsn(
                        rcpt,
                        DSN.addr_bad_dest_system(`Temporary MX lookup error for ${this.route_domain}`, 450),
                    )
                }
                return this.temp_fail(`Temporary MX lookup error for ${this.route_domain}`)
        }

        // none of the above return codes, drop through to DNS
        try {
            const exchanges = await net_utils.get_mx(this.route_domain)

            if (exchanges.length) {
                this.found_mx(this.sort_mx(exchanges))
            } else {
                for (const rcpt of this.todo.rcpt_to) {
                    this.extend_rcpt_with_dsn(
                        rcpt,
                        DSN.addr_bad_dest_system(`Nowhere to deliver mail to for domain: ${this.route_domain}`),
                    )
                }
                this.bounce(`Nowhere to deliver mail to for domain: ${this.route_domain}`)
            }
        } catch (e) {
            this.get_mx_error(e)
        }
    }

    get_mx_error(err) {
        this.lognotice(`MX Lookup for ${this.route_domain} failed: ${err}`)

        if (err.code === dns.NXDOMAIN || err.code === dns.NOTFOUND) {
            for (const rcpt of this.todo.rcpt_to) {
                this.extend_rcpt_with_dsn(rcpt, DSN.addr_bad_dest_system(`No Such Domain: ${this.route_domain}`))
            }
            this.bounce(`No Such Domain: ${this.route_domain}`)
        } else {
            // every other error is transient
            for (const rcpt of this.todo.rcpt_to) {
                this.extend_rcpt_with_dsn(rcpt, DSN.addr_unspecified(`DNS lookup failure: ${this.route_domain}`))
            }
            this.temp_fail(`DNS lookup failure: ${err}`)
        }
    }

    async found_mx(mxs) {
        this.mx_errors = []
        // support RFC 7505 null MX
        if (mxs.length === 1 && mxs[0].priority === 0 && mxs[0].exchange === '') {
            for (const rcpt of this.todo.rcpt_to) {
                this.extend_rcpt_with_dsn(
                    rcpt,
                    DSN.addr_null_mx(`Domain ${this.route_domain} sends and receives no email (NULL MX)`),
                )
            }
            return this.bounce(`Domain ${this.route_domain} sends and receives no email (NULL MX)`)
        }

        if (this.route?.transport === 'lmtp') {
            for (const mx of mxs) mx.using_lmtp = true
        }

        // resolves the MX hostnames to IPs
        this.mxlist = await net_utils.resolve_mx_hosts(mxs)
        if (!obc.cfg.local_mx_ok) this.mxlist = await this.preferred_over_self(this.mxlist)

        const is_preferred = preferred_family[obc.cfg.inet_prefer]
        if (is_preferred) this.mxlist = prefer_family(this.mxlist, is_preferred)

        this.try_deliver()
    }

    // RFC 5321 §5.1: a host that finds itself in the MX list is relaying for the
    // domain, and MUST discard MXs with a preference equal to or greater than its
    // own. Handing the message to another backup lets the backups loop it.
    async preferred_over_self(mxlist) {
        let own
        for (const mx of mxlist) {
            if ((own === undefined || mx.priority < own) && (await this.is_local_mx(mx))) own = mx.priority
        }
        if (own === undefined) return mxlist

        const kept = []
        for (const mx of mxlist) {
            if (mx.priority < own) {
                kept.push(mx)
            } else if (await this.is_local_mx(mx)) {
                this.mx_errors.push(`${mx.exchange} skipped: local MX`)
            } else {
                this.mx_errors.push(`${mx.exchange} skipped: not preferred over local MX (${own})`)
            }
        }
        if (!kept.length) this.logwarn(`${this.route_domain}: this host is its most preferred MX, so not relaying`)
        return kept
    }

    async is_local_mx(mx) {
        // a route relay is where a plugin chose to deliver, often this host (LMTP, a content filter)
        if (this.route?.relay) return false
        return Boolean(mx.from_dns) && (await net_utils.is_local_host(mx.exchange))
    }

    async try_deliver() {
        // are any MXs left?
        if (this.mxlist.length === 0) {
            const reason = `Tried all MXs ${this.route_domain}`
            for (const rcpt of this.todo.rcpt_to) {
                this.extend_rcpt_with_dsn(rcpt, DSN.addr_bad_dest_system(reason))
            }
            const details = this.mx_errors.length ? this.mx_errors.join('; ') : 'no usable MX hosts'
            this.logwarn(`${reason}: ${details}`)
            // per-MX details can expose internal relay IPs. temp_fail's err becomes
            // the bounce reason once retries are exhausted, so pass them out-of-band.
            return this.temp_fail(reason, { mx_errors: [...this.mx_errors] })
        }

        const mx = this.mxlist.shift()

        if (!obc.cfg.local_mx_ok && (await this.is_local_mx(mx))) {
            this.loginfo(`MX ${mx.exchange} is local, skipping since local_mx_ok=false`)
            this.mx_errors.push(`${mx.exchange} skipped: local MX`)
            return this.try_deliver() // try next MX
        }

        if (this.todo.notes.outbound_ip) {
            this.logerror(`notes.outbound_ip is deprecated. Use get_mx.bind instead!`)
            if (!mx.bind) mx.bind = this.todo.notes.outbound_ip
        }

        // Allow transaction notes to set outbound IP helo
        if (this.todo.notes.outbound_helo) {
            mx.bind_helo = this.todo.notes.outbound_helo
        }

        const host = mx.path ? mx.path : mx.exchange
        const lmtp = mx.using_lmtp ? ' using LMTP' : ''
        if (!mx.port) mx.port = mx.using_lmtp ? 24 : 25
        const from_dns = mx.from_dns ? ' (via DNS)' : ''
        const endpoint = new net_utils.Endpoint(mx.path ? { path: mx.path } : { host: mx.exchange, port: mx.port })

        this.logdebug(
            `deliver: ${mx.bind_helo} -> ${host}${lmtp}${from_dns} (${queuelib.delivery_queue.length()}) (${queuelib.temp_fail_queue.length()})`,
        )
        let socket
        try {
            socket = await client_pool.get_client(mx)
        } catch (err) {
            if (/connection timed out|connect ECONNREFUSED/.test(err.message)) {
                logger.notice(this, `Failed to get socket: ${err.message}`)
            } else {
                logger.error(this, `Failed to get socket: ${err.message}`)
            }
            this.mx_errors.push(`${endpoint} ${err.message}`)
            return this.try_deliver() // try next MX
        }
        this.try_deliver_host_on_socket(mx, host, mx.port, socket)
    }

    /** Delivers over this connection, or tries the next server when nothing was decided. */
    async try_deliver_host_on_socket(mx, host, port, socket) {
        const wire = new Wire(socket, this)
        const tls_mode = this.get_tls_mode(mx, host)
        let result
        try {
            result = await new Conversation({
                wire,
                mx,
                host,
                tls_mode,
                todo: this.todo,
                open_body: () => this.data_stream(),
                log: this,
            }).run()
        } catch (err) {
            wire.quit()
            const endpoint = new net_utils.Endpoint(mx.path ? { path: host } : { host, port })
            return this.session_failed(err, { mx, host, endpoint, tls_mode })
        }

        wire.quit()
        return this.settle(result, { mx, host, port })
    }

    async session_failed(err, { mx, host, endpoint, tls_mode }) {
        this.logerror(`${endpoint} ${err instanceof SessionError ? err.message : err.stack}, trying next MX`)
        this.mx_errors.push(`${endpoint} ${err.message}`)

        // A plaintext retry can't satisfy a mandatory mode, and marking would
        // downgrade this host for opportunistic deliveries too.
        const source = tls_socket.is_tls_mandatory(tls_mode) ? undefined : err.cause?.source
        // With TLS NO-GO on, a broken local TLS config must not hold mail. The host isn't
        // at fault, so redeliver to it without TLS rather than marking it for disable_expiry.
        // A copy, because a plugin may reuse its mx objects across messages.
        if (source === 'tls_config' && obtls.cfg?.redis?.disable_for_failed_hosts) {
            this.logwarn(`Outbound TLS config failed (${err.message}); delivering to ${host} without TLS`)
            this.mxlist.unshift(Object.assign(Object.create(Object.getPrototypeOf(mx)), mx, { without_tls: true }))
        }
        if (source === 'tls') await obtls.mark_tls_nogo(host)
        return this.try_deliver()
    }

    /** @param {import('./conversation.js').Result} result */
    async settle({ verdicts, refusal, secured, authenticated }, { mx, host, port }) {
        const rcpts = { delivered: [], deferred: [], bounced: [] }
        let accepted
        for (const [rcpt, { fate, reply }] of verdicts) {
            rcpts[fate].push(rcpt)
            if (fate === 'delivered') accepted = reply
            else set_reply_dsn(rcpt, fate, reply, mx)
        }
        const { delivered, deferred, bounced } = rcpts

        if (refusal) {
            if (refusal.is_permanent) return this.bounce(`${refusal}`, { mx })
            if (!bounced.length) return this.temp_fail(`Remote error: ${refusal}`)
        }

        const refused = [
            {
                recipients: deferred,
                reason: 'Some recipients temporarily failed',
                go_on: (hmail) =>
                    hmail.temp_fail(`Some recipients temp failed: ${deferred.join(', ')}`, {
                        fail_recips: deferred,
                        mx,
                    }),
            },
            {
                recipients: bounced,
                reason: 'Some recipients rejected',
                go_on: (hmail) =>
                    hmail.bounce(`Some recipients failed: ${bounced.join(', ')}`, { bounce_recips: bounced, mx }),
            },
        ].filter(({ recipients }) => recipients.length)

        const same_fate = refused.find(({ recipients }) => recipients.length === verdicts.size)
        if (same_fate) return same_fate.go_on(this)

        // This item's file is the only copy of the message until these are written
        const splits = await Promise.all(refused.map((group) => this.split_off(group)))
        this.unsplit = splits.filter(({ err }) => err)

        if (accepted) {
            const is_ip_from_dns = net.isIP(mx.exchange) && mx.from_dns && !net.isIP(mx.from_dns)
            this.delivered(
                host,
                port,
                mx.using_lmtp ? 'LMTP' : 'SMTP',
                is_ip_from_dns ? mx.from_dns : mx.exchange,
                accepted.text,
                delivered,
                deferred,
                bounced,
                secured,
                authenticated,
            )
        } else {
            this.end_split()
        }

        for (const { hmail, go_on } of splits) {
            if (!hmail) continue
            try {
                go_on(hmail)
            } catch (err) {
                this.logerror(`Handing off the requeued recipients failed: ${err.message}`)
            }
        }
    }

    async split_off(group) {
        try {
            return { ...group, hmail: await this.split_to_new_recipients(group.recipients, group.reason) }
        } catch (err) {
            return { ...group, err }
        }
    }

    // after the delivered hook, which may read the recipients
    end_split() {
        if (this.unsplit.length) return this.split_failed(this.unsplit)
        this.discard()
    }

    extend_rcpt_with_dsn(rcpt, dsn) {
        rcpt.dsn_code = dsn.code
        rcpt.dsn_msg = dsn.msg
        rcpt.dsn_status = `${dsn.cls}.${dsn.sub}.${dsn.det}`
        if (dsn.cls === 4) {
            rcpt.dsn_action = 'delayed'
        } else if (dsn.cls === 5) {
            rcpt.dsn_action = 'failed'
        }
    }

    /** @returns {Promise<string[]>} the bounce message lines */
    async populate_bounce_message(from, to, reason) {
        let buf = ''
        // decoding each chunk on its own would corrupt a UTF-8 character split across chunks
        const decoder = new StringDecoder('utf8')
        const original_header_lines = []
        let headers_done = false
        const header = new message.Header({ logger: logger.module_logger('email-message', this.todo.uuid) })

        let data_stream
        try {
            data_stream = this.data_stream()
        } catch {
            return this.populate_bounce_message_with_headers(from, to, reason, header)
        }

        await new Promise((resolve, reject) => {
            data_stream.on('data', (data) => {
                if (headers_done === false) {
                    buf += decoder.write(data)
                    let results
                    while ((results = utils.line_regexp.exec(buf))) {
                        const this_line = results[1]
                        if (this_line === '\n' || this_line === '\r\n') {
                            headers_done = true
                            break
                        }
                        buf = buf.slice(this_line.length)
                        original_header_lines.push(this_line)
                    }
                }
            })
            data_stream.on('end', resolve)
            data_stream.on('error', (err) => {
                if (err.code === 'ENOENT') return reject(err)
                // a rejected bounce would delete the mail without telling its sender
                this.logerror(`Bouncing without all of the original headers: ${err.message}`)
                resolve()
            })
        })

        if (original_header_lines.length > 0) header.parse(original_header_lines)
        return this.populate_bounce_message_with_headers(from, to, reason, header)
    }

    /**
     * Generates a bounce message
     *
     * hmail.todo.rcpt_to objects should be extended as follows:
     * - dsn_action
     * - dsn_status
     * - dsn_code
     * - dsn_msg
     *
     * - dsn_remote_mta
     *
     * Remote code/message goes here:
     * - dsn_smtp_code
     * - dsn_smtp_extc
     * - dsn_smtp_response
     *
     * @param from
     * @param to
     * @param reason
     * @param header
     * @returns {string[]} the bounce message lines
     */
    populate_bounce_message_with_headers(from, to, reason, header) {
        const CRLF = '\r\n'

        const originalMessageId = single_line(header.get('Message-Id'))

        const bounce_msg_ = config.get('outbound.bounce_message', 'data')
        const bounce_msg_html_ = config.get('outbound.bounce_message_html', 'data')
        const bounce_msg_image_ = config.get('outbound.bounce_message_image', 'data')

        const bounce_header_lines = []
        const bounce_body_lines = []
        const bounce_html_lines = []
        const bounce_image_lines = []
        let bounce_headers_done = false

        const values = {
            date: utils.date_to_str(new Date()),
            me: net_utils.get_primary_host_name(),
            from: single_line(from),
            to: single_line(to),
            subject: single_line(header.get_decoded('Subject')),
            recipients: single_line(this.todo.rcpt_to.join(', ')),
            reason: single_line(reason),
            // one line per recipient, so each is neutralized before the join
            extended_reason: this.todo.rcpt_to
                .map((recip) => {
                    if (recip.reason) {
                        return `${single_line(recip.original)}: ${single_line(recip.reason)}`
                    }
                })
                .join('\n'),
            pid: process.pid,
            msgid: `<${utils.uuid()}@${net_utils.get_primary_host_name()}>`,
        }

        for (let line of bounce_msg_) {
            line = line.replace(/\{(\w+)\}/g, (i, word) => values[word] || '?')

            if (bounce_headers_done === false && line === '') {
                bounce_headers_done = true
            } else if (bounce_headers_done === false) {
                bounce_header_lines.push(line)
            } else if (bounce_headers_done === true) {
                bounce_body_lines.push(line)
            }
        }

        const escaped_chars = {
            '&': 'amp',
            '<': 'lt',
            '>': 'gt',
            '"': 'quot',
            "'": 'apos',
            '\r': '#13',
            '\n': '#10',
        }
        const escape_pattern = new RegExp(`[${Object.keys(escaped_chars).join('')}]`, 'g')

        for (let line of bounce_msg_html_) {
            line = line.replace(/\{(\w+)\}/g, (i, word) => {
                if (word in values) {
                    return String(values[word]).replace(escape_pattern, (m) => `&${escaped_chars[m]};`)
                } else {
                    return '?'
                }
            })

            bounce_html_lines.push(line)
        }

        for (const line of bounce_msg_image_) {
            bounce_image_lines.push(line)
        }

        const boundary = `boundary_${utils.uuid()}`
        const bounce_body = []

        for (const line of bounce_header_lines) {
            bounce_body.push(`${line}${CRLF}`)
        }
        if (!bounce_header_lines.some((line) => /^mime-version:/i.test(line))) {
            bounce_body.push(`MIME-Version: 1.0${CRLF}`)
        }
        bounce_body.push(
            `Content-Type: multipart/report; report-type=delivery-status;${CRLF}    boundary="${boundary}"${CRLF}`,
        )
        // Adding references to original msg id
        if (originalMessageId != '') {
            bounce_body.push(`References: ${originalMessageId}${CRLF}`)
        }

        bounce_body.push(CRLF)
        bounce_body.push(`This is a MIME-encapsulated message.${CRLF}`)
        bounce_body.push(CRLF)

        let boundary_incr = ''
        if (bounce_html_lines.length > 1) {
            boundary_incr = 'a'
            bounce_body.push(`--${boundary}${CRLF}`)
            bounce_body.push(`Content-Type: multipart/related; boundary="${boundary}${boundary_incr}"${CRLF}`)
            bounce_body.push(CRLF)
            bounce_body.push(`--${boundary}${boundary_incr}${CRLF}`)
            boundary_incr = 'b'
            bounce_body.push(`Content-Type: multipart/alternative; boundary="${boundary}${boundary_incr}"${CRLF}`)
            bounce_body.push(CRLF)
        }

        bounce_body.push(`--${boundary}${boundary_incr}${CRLF}`)
        bounce_body.push(text_part('text/plain', bounce_body_lines))
        bounce_body.push(CRLF)

        if (bounce_html_lines.length > 1) {
            bounce_body.push(`--${boundary}${boundary_incr}${CRLF}`)
            bounce_body.push(text_part('text/html', bounce_html_lines))
            bounce_body.push(CRLF)
            bounce_body.push(`--${boundary}${boundary_incr}--${CRLF}`)

            boundary_incr = 'a'
            if (bounce_image_lines.length > 1) {
                bounce_body.push(`--${boundary}${boundary_incr}${CRLF}`)
                for (const line of bounce_image_lines) {
                    bounce_body.push(`${line}${CRLF}`)
                }
                bounce_body.push(CRLF)
            }
            bounce_body.push(`--${boundary}${boundary_incr}--${CRLF}`)
        }

        bounce_body.push(`--${boundary}${CRLF}`)
        bounce_body.push(`Content-type: message/delivery-status${CRLF}`)
        bounce_body.push(CRLF)
        // No Original-Envelope-Id: RFC 3464 §2.2.1 reserves it for the ENVID of MAIL FROM
        bounce_body.push(`Reporting-MTA: dns;${net_utils.get_primary_host_name()}${CRLF}`)
        if (this.todo.queue_time) {
            bounce_body.push(`Arrival-Date: ${utils.date_to_str(new Date(this.todo.queue_time))}${CRLF}`)
        }
        for (const rcpt_to of this.todo.rcpt_to) {
            bounce_body.push(CRLF)
            bounce_body.push(`Final-Recipient: rfc822;${single_line(rcpt_to.address)}${CRLF}`)
            let dsn_action = null
            if (rcpt_to.dsn_action) {
                dsn_action = rcpt_to.dsn_action
            } else if (rcpt_to.dsn_code) {
                if (/^5/.exec(rcpt_to.dsn_code)) {
                    dsn_action = 'failed'
                } else if (/^4/.exec(rcpt_to.dsn_code)) {
                    dsn_action = 'delayed'
                } else if (/^2/.exec(rcpt_to.dsn_code)) {
                    dsn_action = 'delivered'
                }
            } else if (rcpt_to.dsn_smtp_code) {
                if (/^5/.exec(rcpt_to.dsn_smtp_code)) {
                    dsn_action = 'failed'
                } else if (/^4/.exec(rcpt_to.dsn_smtp_code)) {
                    dsn_action = 'delayed'
                } else if (/^2/.exec(rcpt_to.dsn_smtp_code)) {
                    dsn_action = 'delivered'
                }
            }
            if (dsn_action != null) {
                bounce_body.push(`Action: ${single_line(dsn_action)}${CRLF}`)
            }
            let dsn_status = status_for(dsn_action, rcpt_to.dsn_status)
            if (dsn_status) {
                if (rcpt_to.dsn_code || rcpt_to.dsn_msg) {
                    dsn_status += ' ('
                    if (rcpt_to.dsn_code) {
                        dsn_status += rcpt_to.dsn_code
                    }
                    if (rcpt_to.dsn_code || rcpt_to.dsn_msg) {
                        dsn_status += ' '
                    }
                    if (rcpt_to.dsn_msg) {
                        dsn_status += rcpt_to.dsn_msg
                    }
                    dsn_status += ')'
                }
                bounce_body.push(`Status: ${single_line(dsn_status)}${CRLF}`)
            }
            if (rcpt_to.dsn_remote_mta) {
                bounce_body.push(`Remote-MTA: ${single_line(rcpt_to.dsn_remote_mta)}${CRLF}`)
            }
            let diag_code = null
            if (rcpt_to.dsn_smtp_code || rcpt_to.dsn_smtp_extc || rcpt_to.dsn_smtp_response) {
                diag_code = 'smtp;'
                if (rcpt_to.dsn_smtp_code) {
                    diag_code += `${rcpt_to.dsn_smtp_code} `
                }
                if (rcpt_to.dsn_smtp_extc) {
                    diag_code += `${rcpt_to.dsn_smtp_extc} `
                }
                if (rcpt_to.dsn_smtp_response) {
                    diag_code += `${rcpt_to.dsn_smtp_response} `
                }
            }
            if (diag_code != null) {
                bounce_body.push(`Diagnostic-Code: ${single_line(diag_code)}${CRLF}`)
            }
        }
        bounce_body.push(CRLF)

        bounce_body.push(`--${boundary}${CRLF}`)
        bounce_body.push(`Content-Description: Undelivered Message Headers${CRLF}`)
        bounce_body.push(`Content-Type: text/rfc822-headers${CRLF}`)
        bounce_body.push(CRLF)
        for (const line of header.header_list) {
            bounce_body.push(line)
        }
        bounce_body.push(CRLF)

        bounce_body.push(`--${boundary}--${CRLF}`)

        return bounce_body
    }

    bounce(err, opts) {
        this.loginfo(`bouncing mail: ${err}`)
        if (!this.todo) {
            this.once('ready', () => {
                this._bounce(err, opts)
            })
            return
        }
        this._bounce(err, opts)
    }

    _bounce(err, opts) {
        err = new Error(err)
        if (opts) {
            err.mx = opts.mx
            err.deferred_rcpt = opts.fail_recips
            err.bounced_rcpt = opts.bounce_recips
        }
        this.bounce_error = err
        plugins.run_hooks('bounce', this, err)
    }

    bounce_respond(retval) {
        // DENYSOFT is also a plugin timeout, which must not lose the bounce
        if (retval !== constants.cont && retval !== constants.denysoft) {
            this.loginfo(`Plugin responded with: ${retval}. Not sending bounce.`)
            return this.discard()
        }

        const err = this.bounce_error

        if (!this.todo.mail_from.user) {
            // double bounce - mail was already a bounce
            return this.double_bounce('Mail was already a bounce')
        }

        const from = new Address('<>')
        const recip = new Address(this.todo.mail_from.user, this.todo.mail_from.host)
        this.populate_bounce_message(from, recip, err).then(
            (data_lines) => {
                try {
                    outbound.send_email(
                        from,
                        recip,
                        data_lines.join(''),
                        (code, msg) => {
                            if (code === constants.deny) {
                                // failed to even queue the mail
                                return this.double_bounce('Unable to queue the bounce message. Not sending bounce!')
                            }
                            if (code === constants.denysoft) return this.retry_bounce(msg)
                            this.discard()
                        },
                        { origin: this },
                    )
                } catch (err2) {
                    this.double_bounce(`Error queueing the bounce message: ${err2}`)
                }
            },
            (err2) => this.double_bounce(`Error populating bounce message: ${err2}`),
        )
    }

    // The queue couldn't take the bounce, e.g. on a full disk. Without this message
    // its sender would never hear of the failure, so it goes through delivery again.
    async retry_bounce(err) {
        this.logerror(`Unable to queue the bounce message, will retry: ${err}`)
        try {
            await this.save_todo()
        } catch (err2) {
            this.logerror(`A restart will resend ${this.path} to all of its recipients: ${err2.message}`)
        }
        this.num_failures++
        const intervals = obc.cfg.temp_fail_intervals
        const delay = intervals[Math.min(this.num_failures, intervals.length) - 1] ?? 300
        return this.deferred_respond(constants.cont, null, { delay, err })
    }

    // split_failed() leaves fewer recipients than the queue file has. Overwrites the todo in
    // place, padded to its old length, as that also works on a full disk.
    async save_todo() {
        const todo = Buffer.alloc(this.data_start - 4, ' ')
        const json = JSON.stringify(this.todo)
        if (Buffer.byteLength(json) > todo.length) throw new Error('the todo has grown')
        todo.write(json)
        const file = await fs.open(this.path, 'r+')
        try {
            await file.write(todo, 0, todo.length, 4)
            await file.sync()
        } finally {
            await file.close()
        }
    }

    double_bounce(err) {
        this.lognotice(`Double bounce: ${err}`)
        this.discard()
        // TODO: fill this in... ?
        // One strategy is perhaps log to an mbox file. What do other servers do?
        // Another strategy might be delivery "plugins" to cope with this.
    }

    delivered(ip, port, mode, host, response, ok_recips, fail_recips, bounce_recips, secured, authenticated) {
        const delay = (Date.now() - this.todo.queue_time) / 1000
        this.lognotice({
            'delivered file': this.filename,
            domain: this.todo.domain,
            host,
            ip,
            port,
            mode,
            tls: secured ? 'Y' : 'N',
            auth: authenticated ? 'Y' : 'N',
            response,
            delay,
            fails: this.num_failures,
            rcpts: `${ok_recips.length}/${fail_recips.length}/${bounce_recips.length}`,
        })
        plugins.run_hooks('delivered', this, [host, ip, response, delay, port, mode, ok_recips, secured, authenticated])
    }

    // An item leaves delivery by one of these two: for good, or until the next attempt.

    discard() {
        this.remove_queue_file()
        this.free_slot()
    }

    retry_in(delay) {
        this.free_slot()
        queuelib.temp_fail_queue.add(this.filename, delay, () => {
            queuelib.delivery_queue.push(this)
        })
    }

    // The queue sets next_cb for each attempt, and counts every call of it
    free_slot() {
        const { next_cb } = this
        this.next_cb = dummy_func
        next_cb()
    }

    remove_queue_file() {
        fs.unlink(this.path).catch((err) => {
            if (err.code === 'ENOENT') return
            this.logerror(`Can't remove finished ${this.path}, so a restart will resend it: ${err.message}`)
        })
    }

    convert_temp_failed_to_bounce(err, extra) {
        for (const rcpt_to of this.todo.rcpt_to) {
            rcpt_to.dsn_action = 'failed'
            if (rcpt_to.dsn_status) {
                rcpt_to.dsn_status = `${rcpt_to.dsn_status}`.replace(/^4/, '5')
            }
        }
        return this.bounce(err, extra)
    }

    temp_fail(err, extra) {
        logger.debug(this, `Temp fail for: ${err}`)
        this.num_failures++

        // Test for max failures which is configurable.
        if (this.num_failures > obc.cfg.temp_fail_intervals.length) {
            return this.convert_temp_failed_to_bounce(`Too many failures (${err})`, extra)
        }

        const delay = obc.cfg.temp_fail_intervals[this.num_failures - 1]

        plugins.run_hooks('deferred', this, { delay, err, ...(extra || {}) })
    }

    async deferred_respond(retval, msg, params) {
        if (retval !== constants.cont && retval !== constants.denysoft) {
            this.loginfo(`plugin responded with: ${retval}. Not deferring. Deleting mail.`)
            return this.discard()
        }

        let delay = Number.isFinite(params?.delay) ? params.delay * 1000 : 0
        if (retval === constants.denysoft) {
            const parsed = parseInt(msg, 10)
            if (!Number.isNaN(parsed)) delay = parsed * 1000
        }
        if (!Number.isFinite(delay) || delay < 0) delay = 0

        this.loginfo(`Temp failing ${this.filename} for ${delay / 1000} seconds: ${params?.err}`)
        const parts = _qfile.parts(this.filename)
        parts.next_attempt = Date.now() + delay
        parts.attempts = this.num_failures
        const new_filename = _qfile.name(parts)

        try {
            await fs.rename(this.path, path.join(queuelib.queue_dir, new_filename))
            this.path = path.join(queuelib.queue_dir, new_filename)
            this.filename = new_filename
        } catch (err) {
            if (err.code === 'ENOENT') return this.bounce(`Error re-queueing email: ${err}`)
            this.logerror(`Can't rename ${this.path}, so a restart will retry it early: ${err.message}`)
        }

        this.retry_in(delay)
    }

    // The following handler impacts outgoing mail. It removes the queue file.
    delivered_respond(retval, msg) {
        if (retval !== constants.cont && retval !== constants.ok) {
            this.logwarn('delivered plugin responded', { retval, msg })
        }
        this.end_split()
    }

    get_tls_mode(mx, host = mx.exchange) {
        const { force_tls_hosts = [], no_tls_hosts = [] } = obtls.cfg ?? {}
        const listed = (list, names) => names.some((name) => name && net_utils.ip_in_list(list, name))

        // A login is for a relay. The recipient domain says nothing about that server, and `none` would send the login
        // in plaintext.
        const has_login = mx.auth_user && mx.auth_pass
        let mode = listed(no_tls_hosts, [host, mx.from_dns, !has_login && this.todo.domain])
            ? 'none'
            : tls_socket.get_tls_mode(mx, obc.cfg.tls)

        if (this.todo.force_tls) mode = tls_socket.stricter_tls_mode(mode, 'required')
        if (listed(force_tls_hosts, [mx.exchange, mx.from_dns, this.todo.domain])) {
            mode = tls_socket.stricter_tls_mode(mode, 'verified')
        }
        return mode
    }

    sort_mx(mx_list) {
        // MXs must be sorted by priority.
        const sorted = mx_list.sort((a, b) => a.priority - b.priority)

        // Matched priorities must be randomly shuffled.
        // This isn't a very good shuffle but it'll do for now.
        for (let i = 0, l = sorted.length - 1; i < l; i++) {
            if (sorted[i].priority === sorted[i + 1].priority) {
                if (Math.round(Math.random())) {
                    // 0 or 1
                    const j = sorted[i]
                    sorted[i] = sorted[i + 1]
                    sorted[i + 1] = j
                }
            }
        }

        return sorted
    }

    /**
     * @returns {Promise<HMailItem>} the new queue item
     */
    async split_to_new_recipients(recipients, reason) {
        // the retry schedule and the age of the message go on where they are
        const { arrival } = _qfile.parts(this.filename)
        const fname = _qfile.name({ arrival, attempts: this.num_failures })
        this.logdebug(`${reason}: requeueing ${recipients.length} recipients as ${fname}`)
        const new_todo = { ...this.todo, rcpt_to: recipients }
        const todo_json = JSON.stringify(new_todo)
        const tmp_path = path.join(queuelib.queue_dir, `${_qfile.platformDOT}${fname}`)
        const ws = new FsyncWriteStream(tmp_path, {
            flags: constants.WRITE_EXCL,
        })

        const written = new Promise((resolve, reject) => {
            ws.on('error', (err) => {
                ws.destroy()
                reject(new Error(`queue file writer (${fname}): ${err.message ?? err}`))
            })

            outbound
                .build_todo(new_todo, ws)
                .then(() => {
                    const rs = this.data_stream()
                    rs.on('error', (err) => reject(new Error(`hmail.data_stream reader: ${err.message ?? err}`)))
                    rs.on('end', resolve)
                    rs.pipe(ws, { end: false })
                })
                .catch(reject)
        })

        const dest_path = path.join(queuelib.queue_dir, fname)
        try {
            await written
            await ws.close()
            await fs.rename(tmp_path, dest_path)
        } catch (err) {
            // the open may still be in flight; removing the file before it lands would orphan it
            if (!ws.closed) {
                const closed = events.once(ws, 'close').catch(() => {})
                ws.destroy()
                await closed
            }
            await fs.rm(tmp_path, { force: true })
            throw err
        }
        const split_mail = new HMailItem(fname, dest_path, this.notes)
        await new Promise((resolve, reject) => {
            split_mail.once('ready', resolve)
            const failed = (err) => reject(new Error(`loading ${fname}: ${err.message ?? err}`))
            split_mail.once('error', failed)
            split_mail.once('unreadable', (msg, err) => {
                if (err.code === 'ENOENT') return failed(msg)
                // The file is complete, so a transient read error (EMFILE, EIO) must not
                // bounce the mail: a restart would deliver the file as well.
                split_mail.set_todo(todo_json)
                split_mail.file_size = ws.bytesWritten
                split_mail.data_start = ws.bytesWritten - (this.file_size - this.data_start)
                resolve()
            })
        })
        // they would keep this item and todo_json in memory for as long as split_mail is queued
        split_mail.removeAllListeners('error')
        split_mail.removeAllListeners('unreadable')
        // the queue file holds only their addresses, a bounce also reports the reply to each
        split_mail.todo.rcpt_to = recipients
        return split_mail
    }

    /** @param {{ err: Error, recipients: object[] }[]} failures */
    split_failed(failures) {
        const reason = `Error splitting to new recipients: ${failures.map(({ err }) => err.message ?? err).join('; ')}`
        this.logerror(reason)
        this.todo.rcpt_to = failures.flatMap(({ recipients }) => recipients)
        for (const rcpt of this.todo.rcpt_to) {
            this.extend_rcpt_with_dsn(rcpt, DSN.sys_unspecified(reason))
        }
        this.bounce(reason)
    }
}

HMailItem.obtls = obtls

export default HMailItem
export { HMailItem as 'module.exports' }

logger.add_log_methods(HMailItem)
