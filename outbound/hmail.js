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
import smtp_client from '../smtp_client.js'

import client_pool from './client_pool.js'
import _qfile from './qfile.js'
import outbound from './index.js'
import queuelib from './queue.js'
import tls_socket from '../tls_socket.js'
import obc from './config.js'
import obtls from './tls.js'

const FsyncWriteStream = utils.FsyncWriteStream

/////////////////////////////////////////////////////////////////////////////
// HMailItem - encapsulates an individual outbound mail item

function dummy_func() {}

// RFC 5321 §4.5.3.2, in seconds. The DATA termination wait is the long one:
// giving up while the server is still accepting the message duplicates it.
const reply_timeouts = { data: 120, dot: 600, dot_lmtp: 600, quit: 30 }
const default_reply_timeout = 300
const data_block_timeout = 180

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
        this.refcount = 1
        this.todo = null
        this.file_size = 0
        this.next_cb = dummy_func
        this.bounce_error = null
        this.hook = null
        this.mx_errors = []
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
            this.next_cb()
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
            this.next_cb()
            queuelib.temp_fail_queue.add(this.filename, delay_seconds * 1000, () => {
                queuelib.delivery_queue.push(this)
            })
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

    try_deliver_host_on_socket(mx, host, port, socket) {
        const self = this
        let processing_mail = true
        let command = mx.using_lmtp ? 'connect_lmtp' : 'connect'
        let data_stream = null

        // Neither releasing the socket nor QUIT ends the pipe, which would hold the queue file open
        function stop_data() {
            data_stream?.unpipe(socket)
            data_stream?.destroy()
        }

        function release() {
            stop_data()
            client_pool.release_client(socket, mx)
        }

        const endpoint = new net_utils.Endpoint(mx.path ? { path: host } : { host, port })

        for (const l of ['error', 'timeout', 'close', 'end']) {
            socket.removeAllListeners(l)
        }

        socket.setTimeout(default_reply_timeout * 1000)
        socket.once('timeout', function () {
            socket.emit('error', `socket timeout waiting on ${command}`)
        })

        socket.on('error', (err) => {
            if (!processing_mail) return release()

            self.logerror(`Ongoing connection failed to ${endpoint} : ${err}`)
            if (settle_lmtp(`connection failed: ${err}`)) return
            self.mx_errors.push(`${endpoint} ${err}`)
            processing_mail = false
            release()
            // With TLS NO-GO on, a broken local TLS config must not hold mail. The host isn't
            // at fault, so redeliver to it without TLS rather than marking it for disable_expiry.
            // A copy, because a plugin may reuse its mx objects across messages.
            if (err.source === 'tls_config' && !requires_tls && obtls.cfg?.redis?.disable_for_failed_hosts) {
                self.logwarn(`Outbound TLS config failed (${err.message}); delivering to ${host} without TLS`)
                self.mxlist.unshift(Object.assign(Object.create(Object.getPrototypeOf(mx)), mx, { without_tls: true }))
                return self.try_deliver()
            }
            // A plaintext retry can't satisfy a mandatory mode, and marking would
            // downgrade this host for opportunistic deliveries too.
            if (err.source === 'tls' && !requires_tls) return obtls.mark_tls_nogo(host).then(() => self.try_deliver())
            self.try_deliver() // try the next MX
        })

        socket.once('close', () => {
            if (!processing_mail) return release()

            self.logerror(`Remote end ${endpoint} closed connection while we were processing mail`)
            if (settle_lmtp('connection closed')) return
            self.mx_errors.push(`${endpoint} closed connection`)
            processing_mail = false
            release()
            self.try_deliver()
        })

        socket.once('end', () => {
            socket.writable = false
            if (!processing_mail) release()
        })

        let response = []
        let earlier_extc

        let recip_index = 0
        const recipients = this.todo.rcpt_to
        let lmtp_rcpt_idx = 0

        let last_recip = null
        const ok_recips = []
        const fail_recips = []
        const bounce_recips = []
        const tls_mode = this.get_tls_mode(mx, host)
        const requires_tls = tls_socket.is_tls_mandatory(tls_mode)
        let secured = false
        let tls_nogo_since = null
        let authenticating = false
        let authenticated = false
        let smtp_properties = {
            tls: false,
            max_size: 0,
            eightbitmime: false,
            enh_status_codes: false,
            auth: [],
        }

        const meets_tls_mode = () => (tls_mode === 'verified' ? socket.isSecure() : socket.isEncrypted())

        const send_command = (socket.send_command = (cmd, data) => {
            if (!socket.writable) {
                self.logerror('Socket writability went away')
                if (processing_mail) {
                    self.mx_errors.push(`${endpoint} socket not writable`)
                    processing_mail = false
                    release()
                    return self.try_deliver()
                }
                return release()
            }
            if (
                requires_tls &&
                !['EHLO', 'LHLO', 'STARTTLS', 'QUIT'].includes(cmd.toUpperCase()) &&
                !meets_tls_mode()
            ) {
                // For safety against programming mistakes
                self.logerror(
                    'Blocking attempt to send unencrypted data to forced TLS socket. This message indicates a programming error in the software.',
                )
                return abandon_mx(`${cmd} blocked, tls=${tls_mode} session not secured`)
            }

            if (cmd === 'QUIT') stop_data()

            let line = `${cmd}${data ? ` ${data}` : ''}`
            if (cmd === 'dot' || cmd === 'dot_lmtp') {
                line = '.'
            }
            // Don't leak SASL credentials (AUTH PLAIN <base64>, the AUTH LOGIN
            // username and password, the CRAM-MD5 response) into protocol logs.
            const safe =
                authenticating && !/^AUTH\s/i.test(line)
                    ? '[redacted]'
                    : line.replace(/^(AUTH\s+\S+\s+).+$/i, '$1[redacted]')
            if (authenticating) cmd = 'auth'
            self.logprotocol(`C: ${safe}`)
            socket.write(`${line}\r\n`, 'utf8', (err) => {
                if (err) {
                    self.logcrit(`Socket write failed unexpectedly: ${err}`)
                    // We may want to release client here - but I want to get this
                    // line of code in before we do that so we might see some logging
                    // in case of errors.
                    // release();
                }
            })
            command = cmd.toLowerCase()
            response = []
            socket.setTimeout((reply_timeouts[command] ?? default_reply_timeout) * 1000)
        })

        function set_ehlo_props() {
            for (let i = 0, l = response.length; i < l; i++) {
                const r = response[i]
                if (r.toUpperCase() === '8BITMIME') {
                    smtp_properties.eightbitmime = true
                } else if (r.toUpperCase() === 'STARTTLS') {
                    smtp_properties.tls = true
                } else if (r.toUpperCase() === 'ENHANCEDSTATUSCODES') {
                    smtp_properties.enh_status_codes = true
                } else if (r.toUpperCase() === 'SMTPUTF8') {
                    smtp_properties.smtputf8 = true
                } else {
                    // Check for SIZE parameter and limit
                    let matches = r.match(/^SIZE\s+(\d+)$/i)
                    if (matches) {
                        smtp_properties.max_size = matches[1]
                    }
                    // Check for AUTH
                    matches = r.match(/^AUTH\s+(.+)$/i)
                    if (matches) {
                        smtp_properties.auth = matches[1].toUpperCase().split(/\s+/)
                    }
                }
            }
        }

        function get_reverse_path_with_params() {
            const rp = self.todo.mail_from.format(!smtp_properties.smtputf8)
            // RFC 6531 §3.4: a non-ASCII RCPT TO needs the parameter too
            const needs_smtputf8 =
                smtp_properties.smtputf8 &&
                (has_non_ascii(rp) || recipients.some((rcpt) => has_non_ascii(rcpt.format(false))))
            return `FROM:${rp}${needs_smtputf8 ? ' SMTPUTF8' : ''}`
        }

        function abandon_mx(reason) {
            self.logerror(`${endpoint}: ${reason}, trying next MX`)
            self.mx_errors.push(`${endpoint} ${reason}`)
            processing_mail = false
            socket.write('QUIT\r\n', 'utf8') // courtesy
            socket.end()
            release()
            return self.try_deliver()
        }

        function auth_and_mail_phase() {
            if (!authenticated && mx.auth_user && mx.auth_pass) {
                if (!secured && tls_mode !== 'none') {
                    if (tls_nogo_since) {
                        return abandon_mx(
                            `AUTH requires TLS, but ${host} is marked non-TLS since ${tls_nogo_since}. To allow plaintext AUTH, add it to no_tls_hosts`,
                        )
                    }
                    return abandon_mx('AUTH requires TLS')
                }

                if (!(Array.isArray(smtp_properties.auth) && smtp_properties.auth.length)) {
                    // AUTH not offered
                    self.logwarn(
                        `AUTH configured for domain ${self.todo.domain} but host ${host} did not advertise AUTH capability`,
                    )
                    // Try and send the message without authentication
                    return send_command('MAIL', get_reverse_path_with_params())
                }

                if (!mx.auth_type) {
                    // User hasn't specified an authentication type, so we pick one
                    // We'll prefer CRAM-MD5 as it's the most secure that we support.
                    if (smtp_properties.auth.includes('CRAM-MD5')) {
                        mx.auth_type = 'CRAM-MD5'
                    }
                    // PLAIN requires less round-trips compared to LOGIN
                    else if (smtp_properties.auth.includes('PLAIN')) {
                        // PLAIN requires less round trips compared to LOGIN
                        // So we'll make this our 2nd pick.
                        mx.auth_type = 'PLAIN'
                    } else if (smtp_properties.auth.includes('LOGIN')) {
                        mx.auth_type = 'LOGIN'
                    }
                }

                if (!mx.auth_type || (mx.auth_type && !smtp_properties.auth.includes(mx.auth_type.toUpperCase()))) {
                    // No compatible authentication types offered by the server
                    self.logwarn(
                        `AUTH configured for domain ${self.todo.domain} but host ${host}did not offer any compatible types${mx.auth_type ? ` (requested: ${mx.auth_type})` : ''} (offered: ${smtp_properties.auth.join(',')})`,
                    )
                    // Proceed without authentication
                    return send_command('MAIL', get_reverse_path_with_params())
                }

                switch (mx.auth_type.toUpperCase()) {
                    case 'PLAIN':
                        return send_command('AUTH', `PLAIN ${utils.base64(`\0${mx.auth_user}\0${mx.auth_pass}`)}`)
                    case 'LOGIN':
                        authenticating = true
                        return send_command('AUTH', 'LOGIN')
                    case 'CRAM-MD5':
                        authenticating = true
                        return send_command('AUTH', 'CRAM-MD5')
                    default:
                        // Unsupported AUTH type
                        self.logwarn(
                            `Unsupported authentication type ${mx.auth_type.toUpperCase()} requested for domain ${self.todo.domain}`,
                        )
                        return send_command('MAIL', get_reverse_path_with_params())
                }
            }

            return send_command('MAIL', get_reverse_path_with_params())
        }

        function start_tls() {
            socket.once('secure', () => {
                // Set this flag so we don't try STARTTLS again if it
                // is incorrectly offered at EHLO once we are secured.
                secured = true
                send_command(mx.using_lmtp ? 'LHLO' : 'EHLO', mx.bind_helo)
            })
            send_command('STARTTLS')
        }

        // IMPORTANT: do STARTTLS before AUTH for security
        function process_ehlo_data() {
            set_ehlo_props()

            if (secured) return auth_and_mail_phase() // TLS already negotiated

            if (requires_tls) {
                self.logdebug(`Using TLS for domain: ${self.todo.domain}, host: ${host}`)

                if (!smtp_properties.tls) return abandon_mx(`STARTTLS not offered, tls=${tls_mode}`)

                return start_tls()
            }
            if (tls_mode === 'none' || mx.without_tls) return auth_and_mail_phase()
            if (!smtp_properties.tls) return auth_and_mail_phase() // TLS not advertised by remote

            if (obtls.cfg === undefined) {
                self.logerror(`Oops, TLS config not loaded yet!`)
                return auth_and_mail_phase() // no outbound TLS config
            }

            // TLS is configured and available

            // Check Redis and skip for hosts that failed past TLS upgrade
            command = 'tls_nogo_check'
            return obtls
                .check_tls_nogo(host)
                .then((when) => {
                    if (!processing_mail) return
                    if (when) {
                        self.loginfo(`TLS disabled for ${host} because it was marked as non-TLS on ${when}`)
                        tls_nogo_since = when
                        return auth_and_mail_phase()
                    }

                    self.logdebug(`Trying TLS for domain: ${self.todo.domain}, host: ${host}`)
                    start_tls()
                })
                .catch((err) => {
                    if (processing_mail) abandon_mx(`session setup failed: ${err.message}`)
                })
        }

        let fp_called = false

        // Once a recipient has its final LMTP reply, trying the next MX would
        // deliver the message to it again. Settle the replied recipients and
        // temp-fail the rest. Before any final reply, the next MX is safe.
        function settle_lmtp(reason) {
            if (command !== 'dot_lmtp' || lmtp_rcpt_idx === 0) return false
            for (const rcpt of ok_recips.slice(lmtp_rcpt_idx)) {
                rcpt.reason = reason
                rcpt.dsn_action = 'delayed'
                rcpt.dsn_smtp_response = reason
                rcpt.dsn_remote_mta = mx.exchange
                fail_recips.push(rcpt)
            }
            finish_lmtp()
            release()
            return true
        }

        function finish_lmtp() {
            const rejected = new Set([...fail_recips, ...bounce_recips])
            for (let i = ok_recips.length - 1; i >= 0; i--) {
                if (rejected.has(ok_recips[i])) ok_recips.splice(i, 1)
            }
            finish_processing_mail(ok_recips.length > 0)
        }

        /** @returns {Promise<{ err: Error, recipients: object[] } | null>} the failure, when the requeue fails */
        function requeue(recipients, reason, hand_off) {
            self.refcount++
            return self.split_to_new_recipients(recipients, reason).then(
                (hmail) => {
                    self.discard()
                    try {
                        hand_off(hmail)
                    } catch (err) {
                        self.logerror(`Handing off the requeued recipients failed: ${err.message}`)
                    }
                    return null
                },
                (err) => ({ err, recipients }),
            )
        }

        function set_reply_dsn(rcpt, action, code, extc, reply) {
            rcpt.dsn_action = action
            rcpt.dsn_smtp_code = code
            rcpt.dsn_smtp_extc = extc
            rcpt.dsn_status = extc
            rcpt.dsn_smtp_response = reply
            rcpt.dsn_remote_mta = mx.exchange
            // extend_rcpt_with_dsn() may have set these in an earlier attempt
            rcpt.dsn_code = undefined
            rcpt.dsn_msg = undefined
        }

        // Recipients the server already refused at RCPT keep that reply, and bounce if it was a 5yz
        function defer_message(code, extc, reason) {
            const refused = new Set([...fail_recips, ...bounce_recips])
            const deferred = recipients.filter((rcpt) => !refused.has(rcpt))
            for (const rcpt of deferred) {
                rcpt.reason = reason
                set_reply_dsn(rcpt, 'delayed', code, extc, reason)
                // a DSN with a 2.x.x status reports success (RFC 3463 §2)
                if (extc?.startsWith('2')) rcpt.dsn_status = '4.5.0'
            }
            if (bounce_recips.length) {
                fail_recips.push(...deferred)
                return finish_processing_mail(false)
            }
            send_command('QUIT')
            processing_mail = false
            return self.temp_fail(`Upstream error: ${code} ${extc ? `${extc} ` : ''}${reason}`)
        }

        function finish_processing_mail(success) {
            if (fp_called) {
                return self.logerror(`finish_processing_mail called multiple times! Stack: ${new Error().stack}`)
            }
            fp_called = true
            const requeues = []
            if (fail_recips.length) {
                requeues.push(
                    requeue(fail_recips, 'Some recipients temporarily failed', (hmail) =>
                        hmail.temp_fail(`Some recipients temp failed: ${fail_recips.join(', ')}`, {
                            fail_recips,
                            mx,
                        }),
                    ),
                )
            }
            if (bounce_recips.length) {
                requeues.push(
                    requeue(bounce_recips, 'Some recipients rejected', (hmail) =>
                        hmail.bounce(`Some recipients failed: ${bounce_recips.join(', ')}`, {
                            bounce_recips,
                            mx,
                        }),
                    ),
                )
            }
            if (requeues.length) {
                Promise.all(requeues)
                    .then((results) => {
                        const failures = results.filter(Boolean)
                        if (failures.length) self.split_failed(failures)
                    })
                    .catch((err) => self.logerror(`Bouncing the unrequeued recipients failed: ${err.message}`))
            }
            processing_mail = false
            if (success) {
                const reason = response.join(' ')

                let hostname = mx.exchange
                if (net.isIP(hostname) && mx.from_dns && !net.isIP(mx.from_dns)) {
                    hostname = mx.from_dns
                }

                self.delivered(
                    host,
                    port,
                    mx.using_lmtp ? 'LMTP' : 'SMTP',
                    hostname,
                    reason,
                    ok_recips,
                    fail_recips,
                    bounce_recips,
                    secured,
                    authenticated,
                )
            } else {
                self.discard()
            }

            send_command('QUIT')
        }

        socket.on('line', (line) => {
            if (!processing_mail && command !== 'rset') {
                // the server may answer QUIT without closing its side
                if (command === 'quit') return release()
                self.logprotocol(`Received data after stopping processing: ${line}`)
                return
            }
            self.logprotocol(`S: ${line}`)
            // no command is outstanding, and a second EHLO reply would start TLS twice
            if (command === 'tls_nogo_check') return abandon_mx('sent a reply to no command')
            const matches = smtp_regexp.exec(line)
            if (!matches) {
                self.logerror(`Unrecognized response from upstream server: ${line}`)
                if (settle_lmtp('unrecognized response')) return
                self.mx_errors.push(`${endpoint} unrecognized response: ${utils.sanitize(line)}`)
                processing_mail = false
                release()
                return self.try_deliver()
            }

            let reason
            const code = matches[1]
            const cont = matches[2] ?? ' '
            // RFC 2034 §4 wants the code on every line; some servers send it on the first only
            const extc = matches[3] ?? earlier_extc
            earlier_extc = cont === ' ' ? undefined : extc
            const rest = matches[4] ?? ''
            response.push(rest)
            if (smtp_client.is_oversized_reply(response)) {
                self.logerror(`Oversized reply from ${endpoint} to ${command}`)
                if (settle_lmtp('oversized reply')) return
                self.mx_errors.push(`${endpoint} oversized reply`)
                processing_mail = false
                release()
                return self.try_deliver()
            }
            if (cont !== ' ') return

            // RFC 3207's refusal is 454; some servers send 5xx. A 421 closes
            // the session (RFC 5321 §3.8), so it takes the usual 4xx path.
            if (command === 'starttls' && code !== '421' && !smtp_client.is_accepted(command, code)) {
                if (!/^[45]/.test(code)) return abandon_mx(`unexpected reply to STARTTLS (${code})`)
                if (requires_tls) return abandon_mx(`STARTTLS refused (${code}), tls=${tls_mode}`)
                return auth_and_mail_phase()
            }

            if (smtp_client.is_accepted(command, code)) {
                // Successful command, fall through
            } else if (!/^[45]/.test(code)) {
                if (authenticating && code.startsWith('3')) {
                    const resp = response.join(' ')
                    switch (mx.auth_type.toUpperCase()) {
                        case 'LOGIN':
                            if (resp === 'VXNlcm5hbWU6') {
                                // Username:
                                return send_command(utils.base64(mx.auth_user))
                            } else if (resp === 'UGFzc3dvcmQ6') {
                                // Password:
                                return send_command(utils.base64(mx.auth_pass))
                            }
                            break
                        case 'CRAM-MD5':
                            // The response is our challenge
                            return send_command(utils.cram_md5_response(mx.auth_user, mx.auth_pass, resp))
                        default:
                        // This shouldn't happen...
                    }
                }
                // Error
                reason = response.join(' ')
                if (settle_lmtp(`unexpected reply: ${code} ${reason}`)) return
                return defer_message(code, extc, reason)
            } else if (code.match(/^4/) || (code === '552' && command === 'rcpt')) {
                // RFC 5321 §4.5.3.1.10: some servers refuse recipients past their
                // per-message limit with 552 instead of 452, so retry them later
                authenticating = false
                if (/^rcpt/.test(command) || command === 'dot_lmtp') {
                    if (command === 'dot_lmtp') last_recip = ok_recips[lmtp_rcpt_idx]
                    // this recipient was rejected
                    reason = `${code} ${extc ? `${extc} ` : ''}${response.join(' ')}`
                    self.lognotice(`recipient ${last_recip} deferred: ${reason}`)
                    last_recip.reason = reason

                    set_reply_dsn(last_recip, 'delayed', code, extc, response.join(' '))

                    fail_recips.push(last_recip)
                } else if (processing_mail) {
                    return defer_message(code, extc, response.join(' '))
                } else {
                    reason = response.join(' ')
                    self.lognotice(`Error - but not processing mail: ${code} ${extc ? `${extc} ` : ''}${reason}`)
                    return release()
                }
            } else if (code.match(/^5/)) {
                authenticating = false
                if (command === 'ehlo') {
                    // HELO has no STARTTLS, so it can't satisfy a mandatory TLS mode
                    if (requires_tls && !secured) return abandon_mx(`EHLO rejected, tls=${tls_mode} needs STARTTLS`)
                    return send_command('HELO', mx.bind_helo)
                }
                if (command === 'rset') {
                    // Broken server doesn't accept RSET, terminate the connection
                    return release()
                }
                reason = `${code} ${extc ? `${extc} ` : ''}${response.join(' ')}`
                if (/^rcpt/.test(command) || command === 'dot_lmtp') {
                    if (command === 'dot_lmtp') last_recip = ok_recips[lmtp_rcpt_idx]
                    self.lognotice(`recipient ${last_recip} rejected: ${reason}`)
                    last_recip.reason = reason

                    set_reply_dsn(last_recip, 'failed', code, extc, response.join(' '))

                    bounce_recips.push(last_recip)
                } else {
                    for (const rcpt of recipients) {
                        if (bounce_recips.includes(rcpt)) continue
                        rcpt.reason = reason
                        set_reply_dsn(rcpt, 'failed', code, extc, response.join(' '))
                    }
                    send_command('QUIT')
                    processing_mail = false
                    return self.bounce(reason, { mx })
                }
            }

            switch (command) {
                case 'connect':
                    send_command('EHLO', mx.bind_helo)
                    break
                case 'connect_lmtp':
                    send_command('LHLO', mx.bind_helo)
                    break
                case 'lhlo':
                case 'ehlo':
                    process_ehlo_data()
                    break
                case 'starttls': {
                    const tls_options = obtls.get_tls_options(mx)
                    if (tls_mode === 'verified') tls_options.rejectUnauthorized = true

                    smtp_properties = {}
                    socket.upgrade(tls_options, (authorized, verifyError, cert, cipher) => {
                        const loginfo = {
                            verified: authorized,
                        }
                        if (cipher) {
                            loginfo.cipher = cipher.name
                            loginfo.version = cipher.version
                        }
                        if (verifyError) loginfo.error = verifyError
                        if (cert?.subject) {
                            loginfo.cn = cert.subject.CN
                            loginfo.organization = cert.subject.O
                        }
                        if (cert?.issuer) loginfo.issuer = cert.issuer.O
                        if (cert?.valid_to) loginfo.expires = cert.valid_to
                        if (cert?.fingerprint) loginfo.fingerprint = cert.fingerprint
                        self.loginfo('secured', loginfo)

                        if (tls_mode === 'verified' && !authorized) {
                            processing_mail = false
                            socket.end()
                            self.temp_fail('Host failed TLS verification required by configuration.')
                            release()
                        }
                    })
                    break
                }
                case 'auth':
                    authenticating = false
                    authenticated = true
                    send_command('MAIL', get_reverse_path_with_params())
                    break
                case 'helo':
                    // a rejected EHLO must not skip the AUTH credentials' TLS check
                    auth_and_mail_phase()
                    break
                case 'mail':
                    last_recip = recipients[recip_index]
                    recip_index++
                    send_command('RCPT', `TO:${last_recip.format(!smtp_properties.smtputf8)}`)
                    break
                case 'rcpt':
                    // RFC 5321 §4.2.1: any 2yz accepts the recipient, e.g. 251 (will forward)
                    if (last_recip && code.startsWith('2')) {
                        ok_recips.push(last_recip)
                    }
                    if (recip_index === recipients.length) {
                        // End of RCPT TOs
                        if (ok_recips.length > 0) {
                            send_command('DATA')
                        } else {
                            finish_processing_mail(false)
                        }
                    } else {
                        last_recip = recipients[recip_index]
                        recip_index++
                        send_command('RCPT', `TO:${last_recip.format(!smtp_properties.smtputf8)}`)
                    }
                    break
                case 'data': {
                    data_stream = self.data_stream()
                    data_stream.on('data', (data) => {
                        self.logdata(`C: ${data}`)
                    })
                    data_stream.on('error', (err) => {
                        self.logerror(`Reading from the data stream failed: ${err}`)
                    })
                    data_stream.on('end', () => {
                        send_command(mx.using_lmtp ? 'dot_lmtp' : 'dot')
                    })
                    socket.setTimeout(data_block_timeout * 1000)
                    data_stream.pipe(socket, { end: false })
                    break
                }
                case 'dot':
                    finish_processing_mail(true)
                    break
                case 'dot_lmtp':
                    // RFC 2033 §4.2: one reply per accepted recipient, in RCPT order
                    lmtp_rcpt_idx++
                    if (lmtp_rcpt_idx < ok_recips.length) {
                        response = []
                        break
                    }
                    finish_lmtp()
                    break
                case 'quit':
                case 'rset':
                    release()
                    break
                default:
                    // should never get here - means we did something
                    // wrong.
                    throw new Error(`Unknown command: ${command}`)
            }
        })

        if (socket.__fromPool) {
            logger.debug(this, 'got socket, trying to deliver')
            secured = socket.isEncrypted()
            logger.debug(this, `got ${secured ? 'TLS ' : ''}socket, trying to deliver`)
            send_command('MAIL', get_reverse_path_with_params())
        }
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
        const header = new message.Header()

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
     * Upstream code/message goes here:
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
            return this.discard() // calls next_cb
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
        this.remove_queue_file()
        this.next_cb()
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

    discard() {
        this.refcount--
        if (this.refcount === 0) {
            this.remove_queue_file()
            this.next_cb()
        }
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
            return this.discard() // calls next_cb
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

        this.next_cb()

        queuelib.temp_fail_queue.add(this.filename, delay, () => {
            queuelib.delivery_queue.push(this)
        })
    }

    // The following handler impacts outgoing mail. It removes the queue file.
    delivered_respond(retval, msg) {
        if (retval !== constants.cont && retval !== constants.ok) {
            this.logwarn('delivered plugin responded', { retval, msg })
        }
        this.discard()
    }

    get_tls_mode(mx, host = mx.exchange) {
        const { force_tls_hosts = [], no_tls_hosts = [] } = obtls.cfg ?? {}
        const listed = (list, names) => names.some((name) => name && net_utils.ip_in_list(list, name))

        let mode = listed(no_tls_hosts, [host, mx.from_dns, this.todo.domain])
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
     * @returns {Promise<HMailItem>} the new queue item; this one when it already has
     *   only these recipients
     */
    async split_to_new_recipients(recipients, reason) {
        if (recipients.length === this.todo.rcpt_to.length) {
            this.refcount++
            return this
        }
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
        // each failed requeue holds a reference and the one bounce releases one
        for (let i = 1; i < failures.length; i++) this.discard()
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

// RFC 5321 §4.2: the text after the code is optional
const smtp_regexp = /^([2345]\d\d)(?:([ -])#?(?:(\d\.\d{1,3}\.\d{1,3})\s)?(.*)|\r?\n?$)/
