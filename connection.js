// a single connection

import dns from 'node:dns'
import net from 'node:net'
import os from 'node:os'

// npm libs
import config from '@haraka/config'
import * as constants from '@haraka/constants'
import * as net_utils from '@haraka/net-utils'
import Notes from '@haraka/notes'
import * as utils from '@haraka/utils'
import { Address } from '@haraka/email-address'
import ResultStore from '@haraka/results'

// Haraka libs
import logger from './logger.js'
import trans from './transaction.js'
import plugins from './plugins.js'
const rfc1869 = utils.rfc1869
import outbound from './outbound/index.js'
import Server from './server.js'

const states = constants.connection.state
const refusals = new Set([constants.deny, constants.denysoft, constants.denydisconnect, constants.denysoftdisconnect])
const version = utils.getVersion(import.meta.dirname)

const hostname_re = /^(?:[a-z0-9_-]{1,63}\.)*[a-z0-9_-]{1,63}\.?$/i
// RFC 3696 §2: a TLD is never all-numeric, so 1.2.3 is a malformed IP
const numeric_tld_re = /(?:^|\.)\d+\.?$/

// RFC 5321 §4.1.1.1 wants a Domain or an address literal. Underscores, dotless
// names, bare IPs and untagged IPv6 literals are common in the wild, so they
// pass here and helo.checks scores them.
function is_hostname_or_ip(host) {
    if (typeof host !== 'string') return false
    if (net.isIP(host)) return true
    const literal = /^\[(?:ipv6:(.+)|(.+))\]$/i.exec(host)
    if (literal) return literal[1] ? net.isIPv6(literal[1]) : net.isIP(literal[2]) !== 0
    if (host.replace(/\.$/, '').length > 253) return false
    return hostname_re.test(host) && !numeric_tld_re.test(host)
}

// RFC 2034 §4: an enhanced status code starts the reply text
const enhanced_code_re = /^([245]\.\d{1,3}\.\d{1,3})(?: |$)/

function with_uuid(text, tag) {
    if (!tag) return text
    const status = enhanced_code_re.exec(text)?.[1]
    if (!status) return `${tag} ${text}`.trimEnd()
    return `${status} ${tag} ${text.slice(status.length).trimStart()}`.trimEnd()
}

// RFC 5321 §4.1.3: an IPv6 address literal is tagged
function address_literal(ip) {
    return `[${net.isIPv6(ip ?? '') ? 'IPv6:' : ''}${ip}]`
}

const MAX_POST_DATA_BYTES = 8192
// far above any legitimate pipeline group
const MAX_PENDING_COMMAND_BYTES = 1024 * 1024

const cfg = config.get('connection.ini', {
    booleans: [
        '-main.strict_rfc1869',
        '-main.postel',
        '+main.smtputf8',
        '+main.strict_esmtp_params',
        '+headers.add_received',
        '+headers.show_version',
        '+headers.clean_auth_results',
    ],
})

// Count LF-terminated commands in the post-DATA buffer, which process_data() has
// already bounded to MAX_POST_DATA_BYTES. Every complete command is counted so
// respond() can answer each with a 503 and keep the client's response count in sync.
function count_complete_commands(buf) {
    let count = 0
    let rest = buf
    let offset
    while ((offset = utils.indexOfLF(rest)) !== -1) {
        count++
        rest = rest.slice(offset + 1)
    }
    return count
}

// RFC 5321 §4.1.1.11: a MAIL or RCPT parameter belongs to an extension, and is
// valid only when the EHLO reply advertised that extension. MAIL also accepts
// a parameter named for an advertised keyword, such as SIZE, AUTH and REQUIRETLS.
const extension_params = {
    mail: {
        '8BITMIME': ['BODY'],
        BINARYMIME: ['BODY'],
        DSN: ['RET', 'ENVID'],
        FUTURERELEASE: ['HOLDFOR', 'HOLDUNTIL'],
        DELIVERBY: ['BY'],
    },
    rcpt: { DSN: ['NOTIFY', 'ORCPT'], RRVS: ['RRVS'] },
}

const CRLF = Buffer.from('\r\n')

// Postfix strips every CR before the LF, so it reads .<CR><CR><LF> as end-of-DATA.
// Collapsing the run makes Haraka agree, and also repairs clients that double the CR
// (sSMTP + PHP 8 mail()).
function collapse_trailing_crs(line) {
    const lf = line.length - 1
    if (line[lf] !== 0x0a) return line
    let first_cr = lf
    while (first_cr > 0 && line[first_cr - 1] === 0x0d) first_cr--
    if (lf - first_cr <= 1) return line
    return Buffer.concat([line.subarray(0, first_cr), CRLF])
}

const rcpt_replies = new Set([
    constants.deny,
    constants.denydisconnect,
    constants.denysoft,
    constants.denysoftdisconnect,
    constants.ok,
])

class Connection {
    #postmaster_rcpt = false
    #auth_line = false

    constructor(client, server) {
        this.client = client
        this.server = server

        this.local = {
            ip: null,
            port: null,
            host: net_utils.get_primary_host_name(),
            info: 'Haraka',
        }
        this.remote = {
            ip: null,
            port: null,
            host: null,
            info: null,
            closed: false,
            is_private: false,
            is_local: false,
            every_hop_local: null,
        }
        this.hello = {
            host: null,
            verb: null,
        }
        this.tls = {
            enabled: false,
            advertised: false,
            verified: false,
            cipher: {},
        }
        this.proxy = {
            allowed: false,
            applied: false,
            ip: null,
            type: null,
            timer: null,
        }
        this.set('tls', 'enabled', !!server.has_tls)

        this.current_data = null
        this.current_line = null
        this.state = states.PAUSE
        this.encoding = 'utf8'
        this.prev_state = null
        this.awaiting_data_reply = false
        this.loop_code = null
        this.loop_msg = null
        this.uuid = utils.uuid()
        this.notes = new Notes()
        this.transaction = null
        this.tran_count = 0
        this.capabilities = null
        this.early_talker = false
        this.pipelining = false
        this._relaying = false
        this.esmtp = false
        this.last_response = null
        this.hooks_to_run = []
        this.start_time = Date.now()
        this.last_reject = ''
        this.totalbytes = 0
        this.rcpt_count = {
            accept: 0,
            tempfail: 0,
            reject: 0,
        }
        this.msg_count = {
            accept: 0,
            tempfail: 0,
            reject: 0,
        }
        this.results = new ResultStore(this)
        this.errors = 0
        this.last_rcpt_msg = null
        this.hook = null
        if (cfg.headers.show_version) {
            this.local.info += `/${version}`
        }
        Connection.setupClient(this)
    }
    static setupClient(self) {
        const local_addr = self.server.address()
        // a unix socket listener's address() is its path, and its peers have no IP:
        // only local processes can reach it, so it is a loopback client
        const is_unix = !self.client.remoteAddress && typeof local_addr === 'string'
        const ip = is_unix ? '127.0.0.1' : self.client.remoteAddress
        if (!ip) {
            self.logdebug('setupClient got no IP address for this connection!')
            self.client.destroy()
            return
        }

        self.set('local', 'ip', is_unix ? ip : net_utils.normalize_ip(self.client.localAddress || local_addr.address))
        self.set('local', 'port', is_unix ? 0 : self.client.localPort || local_addr.port)
        self.results.add({ name: 'local' }, self.local)

        self.set('remote', 'ip', net_utils.normalize_ip(ip))
        self.set('remote', 'port', is_unix ? 0 : self.client.remotePort)
        self.results.add({ name: 'remote' }, self.remote)

        self.lognotice('connect', {
            ip: self.remote.ip,
            port: self.remote.port,
            local_ip: self.local.ip,
            local_port: self.local.port,
        })

        if (!self.client.on) return

        const log_data = { ip: self.remote.ip }
        if (self.remote.host) log_data.host = self.remote.host

        self.client.on('end', () => {
            if (self.state >= states.DISCONNECTING) return
            self.remote.closed = true
            self.loginfo('client half closed connection', log_data)
            self.fail()
        })

        self.client.on('close', () => {
            if (self.state >= states.DISCONNECTING) return
            self.remote.closed = true
            self.loginfo('client dropped connection', log_data)
            self.fail()
        })

        self.client.on('error', (err) => {
            if (self.state >= states.DISCONNECTING) return
            self.loginfo(`client connection error: ${err}`, log_data)
            self.fail()
        })

        self.client.on('timeout', () => {
            // FIN has sent, when timeout just destroy socket
            if (self.state >= states.DISCONNECTED) {
                self.client.destroy()
                self.loginfo(`timeout, destroy socket (state:${self.state})`)
                return
            }
            if (self.state >= states.DISCONNECTING) return
            self.respond(421, 'timeout', () => {
                self.fail('client connection timed out', log_data)
            })
        })

        self.client.on('data', (data) => {
            self.process_data(data)
        })

        self.client.on('drain', () => {
            self._process_data()
        })

        // SMTPS pre-parser state: proxy means the PROXY line was already consumed;
        // peer_allowed means a trusted PROXY peer sent direct TLS instead.
        const smtps = self.client.haraka_smtps
        if (smtps?.proxy) {
            self.proxy.allowed = true
            return
        }

        if (smtps?.peer_allowed) {
            plugins.run_hooks('connect_init', self)
            return
        }

        if (net_utils.is_haproxy_allowed(self.remote.ip)) {
            self.proxy.allowed = true
            // Wait for PROXY command
            self.proxy.timer = setTimeout(() => {
                self.respond(421, 'PROXY timeout', () => {
                    self.disconnect()
                })
            }, 30 * 1000)
        } else {
            plugins.run_hooks('connect_init', self)
        }
    }
    setTLS(obj) {
        this.set('hello', 'host', undefined)
        this.set('tls', 'enabled', true)
        this.set('tls', 'advertised', false)
        for (const t of ['cipher', 'verified', 'verifyError', 'peerCertificate']) {
            if (obj[t] === undefined) continue
            this.set('tls', t, obj[t])
        }
        // prior to 2017-07, authorized and verified were both used. Verified
        // seems to be the more common and has the property updated in the
        // tls object. However, authorized has been up-to-date in the notes. Store
        // in both, for backwards compatibility.
        this.notes.tls = {
            authorized: obj.verified, // legacy name
            authorizationError: obj.verifyError,
            cipher: obj.cipher,
            peerCertificate: obj.peerCertificate,
        }
    }
    set(prop_str, val) {
        if (arguments.length === 3) {
            prop_str = `${arguments[0]}.${arguments[1]}`
            val = arguments[2]
        }

        const path_parts = prop_str.split('.')
        let loc = this
        for (let i = 0; i < path_parts.length; i++) {
            const part = path_parts[i]
            if (part === '__proto__' || part === 'constructor') continue

            // while another part remains
            if (i < path_parts.length - 1) {
                if (loc[part] === undefined) loc[part] = {} // initialize
                loc = loc[part] // descend
                continue
            }

            // last part, so assign the value
            loc[part] = val
        }

        if (prop_str === 'remote.ip') {
            const is_local = net_utils.is_local_ip(this.remote.ip)
            this.set('remote.is_local', is_local)
            // XCLIENT and PROXY replace the socket peer's IP with the client
            // it vouches for. A local client behind a remote relay is not a
            // local connection, so locality is sticky-false across hops.
            this.set('remote.every_hop_local', is_local && this.remote.every_hop_local !== false)
            if (is_local) {
                this.set('remote.is_private', true)
            } else {
                this.set('remote.is_private', net_utils.is_private_ip(this.remote.ip))
            }
        }
    }
    get(prop_str) {
        return prop_str.split('.').reduce((prev, curr) => {
            return prev ? prev[curr] : undefined
        }, this)
    }
    set relaying(val) {
        if (this.transaction) {
            this.transaction._relaying = val
        } else {
            this._relaying = val
        }
    }
    get relaying() {
        if (this.transaction && '_relaying' in this.transaction) return this.transaction._relaying
        return this._relaying
    }
    process_line(line) {
        if (this.state >= states.DISCONNECTING) {
            if (logger.would_log(logger.LOGPROTOCOL)) {
                this.logprotocol(`C: (after-disconnect): ${this.current_line}`, {
                    state: this.state,
                })
            }
            this.loginfo(`data after disconnect from ${this.remote.ip}`)
            return
        }

        if (this.state === states.DATA) {
            if (logger.would_log(logger.LOGDATA)) {
                this.logdata(`C: ${line}`)
            }
            this.accumulate_data(line)
            return
        }

        this.current_line = line.toString(this.encoding).replace(/\r?\n/, '')
        if (logger.would_log(logger.LOGPROTOCOL)) {
            this.logprotocol(`C: ${this.current_line}`, { state: this.state })
        }

        // Check for non-ASCII characters
        /* eslint no-control-regex: 0 */
        if (/[^\x00-\x7F]/.test(this.current_line)) {
            // See if this is a TLS handshake
            const buf = Buffer.from(this.current_line.slice(0, 3), 'binary')
            if (
                buf[0] === 0x16 &&
                buf[1] === 0x03 &&
                (buf[2] === 0x00 || buf[2] === 0x01) // SSLv3/TLS1.x format
            ) {
                // Nuke the current input buffer to prevent processing further input
                this.current_data = null
                this.respond(501, 'SSL attempted over a non-SSL socket')
                this.disconnect()
                return
            } else if (this.hello.verb == 'HELO') {
                return this.respond(501, 'Syntax error (8-bit characters not allowed)')
            }
        }

        if (this.state === states.CMD) {
            this.state = states.PAUSE_SMTP
            const matches = /^([^ ]*)( +(.*))?$/.exec(this.current_line)
            if (!matches) {
                return plugins.run_hooks('unrecognized_command', this, [this.current_line])
            }
            const cmd = matches[1]
            const method = `cmd_${cmd.toLowerCase()}`
            const remaining = matches[3] || ''
            // RFC 4954 §4: during an AUTH challenge every line except QUIT is
            // SASL continuation data, even when it starts with a command verb.
            const in_auth = Boolean(this.notes.authenticating)
            const isCommand = this[method] && (!in_auth || method === 'cmd_quit')
            this.#auth_line = in_auth || method === 'cmd_auth'
            if (isCommand) {
                try {
                    this[method](remaining)
                } catch (err) {
                    this.internal_error(method, err)
                }
            } else {
                // unrecognized command
                plugins.run_hooks('unrecognized_command', this, [cmd, remaining])
            }
        } else if (this.state === states.LOOP) {
            // Allow QUIT
            if (this.current_line.toUpperCase() === 'QUIT') {
                this.state = states.PAUSE_SMTP
                this.cmd_quit()
            } else if (this.loop_code >= 500) {
                // RFC 5321 §3.1: after a 554 greeting, wait for QUIT and answer 503
                this.respond(503, this.loop_msg)
            } else {
                this.respond(this.loop_code, this.loop_msg)
            }
        } else if (this.state === states.PAUSE_SMTP) {
            // Do nothing
        } else {
            throw new Error(`unknown state ${this.state}`)
        }
    }
    process_data(data) {
        if (this.state >= states.DISCONNECTING) {
            this.loginfo(`data after disconnect from ${this.remote.ip}`)
            return
        }

        if (!this.current_data || !this.current_data.length) {
            this.current_data = data
        } else {
            // Data left over in buffer
            const buf = Buffer.concat([this.current_data, data], this.current_data.length + data.length)
            this.current_data = buf
        }

        this._process_data()

        // Checked after processing so it also covers the read that carries the end-of-DATA
        // terminator and a pipelined command together. A compliant client sends nothing in
        // the soft-paused post-DATA window; a flood there is a pipelining attack.
        if (this.awaiting_data_reply && this.current_data?.length > MAX_POST_DATA_BYTES) {
            this.loginfo(`dropping ${this.current_data.length}B pipelined after DATA from ${this.remote.ip}`)
            this.current_data = null
            this.disconnect()
        }

        if (
            this.state !== states.DATA &&
            this.state !== states.PAUSE_DATA &&
            this.current_data?.length > MAX_PENDING_COMMAND_BYTES
        ) {
            this.loginfo(`dropping ${this.current_data.length}B of unprocessed commands from ${this.remote.ip}`)
            this.disconnect()
            this.client.destroy()
        }
    }
    _process_data() {
        // We *must* detect disconnected connections here as the state
        // only transitions to states.CMD in the respond function below.
        // Otherwise if multiple commands are pipelined and then the
        // connection is dropped; we'll end up in the function forever.
        if (this.state >= states.DISCONNECTING) return

        const in_data = this.state === states.PAUSE_DATA || this.state === states.DATA
        const base_limit = in_data ? cfg.max.data_line_length : cfg.max.line_length
        // RFC 5321 §4.5.3.1.6: the text line limit excludes the dot added by dot-stuffing
        const line_limit = () => (in_data && this.current_data?.[0] === 0x2e ? base_limit + 1 : base_limit)

        let offset
        while (this.current_data && (offset = utils.indexOfLF(this.current_data, line_limit())) !== -1) {
            if (this.state === states.PAUSE_DATA) {
                return
            }
            // answer no more commands until the client reads the queued replies ('drain')
            if (this.state !== states.DATA && this.client.writableNeedDrain) return
            let this_line = this.current_data.slice(0, offset + 1)
            // Hack: bypass this code to allow HAProxy's PROXY extension
            const proxyStart = this.proxy.allowed && /^PROXY /.test(this_line)
            if (this.state === states.PAUSE && proxyStart) {
                this._clear_proxy_timer()
                this.state = states.CMD
                this.current_data = this.current_data.slice(this_line.length)
                this.process_line(this_line)
            }
            // Detect early_talker but allow PIPELINING extension (ESMTP)
            else if ((this.state === states.PAUSE || this.state === states.PAUSE_SMTP) && !this.esmtp) {
                // Allow EHLO/HELO to be pipelined with PROXY
                if (this.proxy.allowed && /^(?:EH|HE)LO /i.test(this_line)) return
                if (!this.early_talker) {
                    this_line = this_line.toString().replace(/\r?\n/, '')
                    this.logdebug('[early_talker]', {
                        state: this.state,
                        esmtp: this.esmtp,
                        line: this_line,
                    })
                }
                // respond() runs this again once the hook answers
                this.early_talker = true
                break
            } else if ((this.state === states.PAUSE || this.state === states.PAUSE_SMTP) && this.esmtp) {
                let valid = true
                const cmd = this_line.toString('ascii').slice(0, 4).toUpperCase()
                switch (cmd) {
                    case 'RSET':
                    case 'MAIL':
                    case 'SEND':
                    case 'SOML':
                    case 'SAML':
                    case 'RCPT':
                        // These can be anywhere in the group
                        break
                    default:
                        // Anything else *MUST* be the last command in the group
                        if (this_line.length !== this.current_data.length) {
                            valid = false
                        }
                        break
                }
                if (valid) {
                    // Valid PIPELINING
                    // We *don't want to process this yet otherwise the
                    // current_data buffer will be lost.  The respond()
                    // function will call this function again once it
                    // has reset the state back to states.CMD and this
                    // ensures that we only process one command at a
                    // time.
                    this.pipelining = true
                    this.logdebug(`pipeline: ${this_line}`)
                } else {
                    // Invalid pipeline sequence
                    // Treat this as early talker
                    if (!this.early_talker) {
                        this.logdebug('[early_talker]', {
                            state: this.state,
                            esmtp: this.esmtp,
                            line: this_line,
                        })
                    }
                    this.early_talker = true
                }
                break
            } else {
                this.current_data = this.current_data.slice(this_line.length)
                this.process_line(this_line)
            }
        }

        // Once end-of-DATA is seen the message is complete, so bytes still buffered are
        // pipelined commands, not body. Measuring them against data_line_length would
        // wrap them and flag the finished transaction; respond() judges them instead.
        const maxlength = line_limit()
        if (
            this.current_data &&
            !this.awaiting_data_reply &&
            this.current_data.length > maxlength &&
            utils.indexOfLF(this.current_data, maxlength) === -1
        ) {
            if (this.state !== states.DATA && this.state !== states.PAUSE_DATA) {
                // RFC 5321 §3.8: a server that closes the session answers 421
                this.client.pause()
                this.current_data = null
                return this.respond(421, 'Command line too long', () => {
                    this.disconnect()
                })
            } else {
                this.loginfo(`DATA line length (${this.current_data.length}) exceeds limit of ${maxlength} bytes`)
                this.transaction.notes.data_line_length_exceeded = true
                const b = Buffer.concat(
                    [
                        this.current_data.slice(0, maxlength - 2),
                        Buffer.from('\r\n ', 'utf8'),
                        this.current_data.slice(maxlength - 2),
                    ],
                    this.current_data.length + 3,
                )
                this.current_data = b
                return this._process_data()
            }
        }
    }
    respond(code, msg, func) {
        let uuid = ''
        let messages

        if (this.state >= states.DISCONNECTING) {
            if (func) func()
            return
        }

        // First reply after end-of-DATA. The socket was only soft-paused, so current_data
        // holds whatever the client pipelined before it saw this reply. If our end-of-DATA
        // detection disagreed with the sender's, those bytes are attacker-authored, so none
        // of them run (GHSA-rp4q-8m6x-c43c) -- not even the RSET/MAIL FROM that RFC 2920
        // sec 3.1 would otherwise allow here. Each complete command is answered 503 below:
        // sec 3.1 has the client correlating responses by count, so silence desynchronises it.
        let refused_after_data = 0
        if (this.awaiting_data_reply) {
            this.awaiting_data_reply = false
            if (this.current_data?.length) {
                refused_after_data = count_complete_commands(this.current_data)
                this.lognotice('command pipelined after end of DATA - refused', {
                    remote: this.remote.ip,
                    buffered: this.current_data.length,
                    commands: refused_after_data,
                })
                this.current_data = null
            }
        }

        // Check to see if DSN object was passed in
        if (typeof msg === 'object' && msg.constructor.name === 'DSN') {
            // Override
            code = msg.code
            msg = msg.reply
        }

        if (!Array.isArray(msg)) {
            messages = msg.toString().split(/\n/)
        } else {
            messages = msg.slice()
        }
        messages = messages.filter((msg2) => /\S/.test(msg2))

        // RFC 5321 §4.2: the text is optional, but the reply line is not
        if (!messages.length) messages = ['']

        if (code >= 400) {
            this.last_reject = `${code} ${messages.join(' ')}`
            if (cfg.uuid.deny_chars) {
                uuid = (this.transaction || this).uuid
                if (cfg.uuid.deny_chars > 1) {
                    uuid = uuid.slice(0, cfg.uuid.deny_chars)
                }
            }
        }

        let buf = ''
        const hostname = os.hostname().split('.').shift()
        const tag = uuid ? `[${uuid}@${hostname}]` : ''

        for (const [i, mess] of messages.entries()) {
            const text = with_uuid(mess, tag)
            // RFC 4954 §4: continue-req = "334" SP [base64]
            const line = text || code === 334 ? `${code}${i < messages.length - 1 ? '-' : ' '}${text}` : `${code}`
            this.logprotocol(`S: ${line}`)
            buf = `${buf}${line}\r\n`
        }

        for (let i = 0; i < refused_after_data; i++) {
            const line = '503 Bad sequence of commands - pipelined after end of DATA'
            this.logprotocol(`S: ${line}`)
            buf = `${buf}${line}\r\n`
        }

        if (this.client.write === undefined) return buf // testing

        try {
            this.client.write(buf)
        } catch (err) {
            return this.fail(`Writing response: ${buf} failed: ${err}`)
        }

        // Store the last response
        this.last_response = buf

        // Don't change loop state
        if (this.state !== states.LOOP) {
            this.state = states.CMD
        }

        // Run optional closure before handling and further commands
        if (func) func()

        // Process any buffered commands (PIPELINING). Deferred so that a long
        // pipeline does not recurse
        setImmediate(() => this._process_data())
    }
    fail(err, err_data) {
        if (err) this.logwarn(err, err_data)
        this.hooks_to_run = []
        this.disconnect()
    }
    disconnect() {
        if (this.state >= states.DISCONNECTING) return
        this.state = states.DISCONNECTING
        this.current_data = null // don't process any more data we have already received
        // the client can disconnect before sending its PROXY header
        this._clear_proxy_timer()
        this.reset_transaction(() => {
            plugins.run_hooks('disconnect', this)
        })
    }
    disconnect_respond() {
        const logdetail = {
            ip: this.remote.ip,
            rdns: this.remote.host ? this.remote.host : '',
            helo: this.hello.host ? this.hello.host : '',
            relay: this.relaying ? 'Y' : 'N',
            early: this.early_talker ? 'Y' : 'N',
            esmtp: this.esmtp ? 'Y' : 'N',
            tls: this.tls.enabled ? 'Y' : 'N',
            pipe: this.pipelining ? 'Y' : 'N',
            errors: this.errors,
            txns: this.tran_count,
            rcpts: `${this.rcpt_count.accept}/${this.rcpt_count.tempfail}/${this.rcpt_count.reject}`,
            msgs: `${this.msg_count.accept}/${this.msg_count.tempfail}/${this.msg_count.reject}`,
            bytes: this.totalbytes,
            lr: this.last_reject ? this.last_reject : '',
            time: (Date.now() - this.start_time) / 1000,
        }

        this.results.add(
            { name: 'disconnect' },
            {
                duration: (Date.now() - this.start_time) / 1000,
            },
        )
        this.lognotice('disconnect', logdetail)
        this.state = states.DISCONNECTED
        this.client.end()
    }
    get_capabilities() {
        return []
    }
    param_error(verb, params) {
        if (!cfg.main.strict_esmtp_params) return
        const advertised = new Set((this.capabilities ?? []).slice(1).map((c) => c.split(' ')[0].toUpperCase()))
        const allowed = new Set(verb === 'mail' ? advertised : [])
        for (const [ext, names] of Object.entries(extension_params[verb])) {
            if (advertised.has(ext)) for (const name of names) allowed.add(name)
        }
        for (const name of Object.keys(params)) {
            if (!allowed.has(name)) return [555, `Unsupported parameter ${name}`]
        }
        if ('SIZE' in params && !/^\d{1,20}$/.test(params.SIZE ?? '')) {
            return [501, 'Invalid SIZE value']
        }
        if ('BODY' in params) {
            const bodies = ['7BIT', '8BITMIME', ...(advertised.has('BINARYMIME') ? ['BINARYMIME'] : [])]
            if (!bodies.includes(params.BODY?.toUpperCase())) return [501, 'Invalid BODY value']
        }
    }
    internal_error(where, err) {
        this.logerror(`${where} failed:`, err)
        this.respond(421, 'Internal Server Error', () => {
            this.disconnect()
        })
    }
    tran_uuid() {
        this.tran_count++
        return `${this.uuid}.${this.tran_count}`
    }
    reset_transaction(cb) {
        this.results.add(
            { name: 'reset' },
            {
                duration: (Date.now() - this.start_time) / 1000,
            },
        )
        if (this.transaction && this.transaction.resetting === false) {
            // Pause connection to allow the hook to complete
            this.pause()
            this.transaction.resetting = true
            plugins.run_hooks('reset_transaction', this, cb)
        } else {
            // a disconnect cancels a running reset_transaction hook, so its respond never runs
            this.drop_transaction()
            if (cb) cb()
        }
    }
    drop_transaction() {
        this.transaction?.message_stream?.destroy()
        this.transaction = null
    }
    reset_transaction_respond(retval, msg, cb) {
        this.drop_transaction()
        if (cb) cb()
        // Allow the connection to continue
        this.resume()
    }
    async init_transaction() {
        // a callback would never be called, so fail loudly for callback-style callers
        if (arguments.length) throw new TypeError('init_transaction() takes no callback; await it')
        await new Promise((resolve) => this.reset_transaction(resolve))
        this.transaction = trans.createTransaction(this.tran_uuid(), cfg)
        this.transaction.message_stream.on('error', (err) => {
            this.logcrit(`message_stream error: ${err.message}`)
            this.respond('421', 'Internal Server Error', () => {
                this.disconnect()
            })
        })
        this.transaction.results = new ResultStore(this)
    }
    loop_respond(code, msg) {
        if (this.state >= states.DISCONNECTING) return
        this.state = states.LOOP
        this.loop_code = code
        this.loop_msg = msg
        this.respond(code, msg)
    }
    pause() {
        if (this.state >= states.DISCONNECTING) return
        // data_done has paused already, and pausing the socket would hide pipelined commands
        if (this.awaiting_data_reply) return
        this.client.pause()
        if (this.state !== states.PAUSE_DATA) this.prev_state = this.state
        this.state = states.PAUSE_DATA
    }
    resume() {
        if (this.state >= states.DISCONNECTING) return
        this.client.resume()
        // the message is complete: respond() ends this pause, or what follows would be read as DATA
        if (this.awaiting_data_reply) return
        if (this.prev_state && this.state === states.PAUSE_DATA) {
            this.state = this.prev_state
        }
        this.prev_state = null
        setImmediate(() => this._process_data())
    }
    /////////////////////////////////////////////////////////////////////////////
    // SMTP Responses
    connect_init_respond() {
        this.logdebug('running connect_init_respond')
        plugins.run_hooks('lookup_rdns', this)
    }
    lookup_rdns_respond(retval, msg) {
        switch (retval) {
            case constants.ok:
                this.set('remote', 'host', this._rdns_host(msg))
                this.set('remote', 'info', this.remote.info || this.remote.host)
                plugins.run_hooks('connect', this)
                break
            case constants.deny:
                this.loop_respond(554, msg || 'rDNS Lookup Failed')
                break
            case constants.denydisconnect:
            case constants.disconnect:
                this.respond(554, msg || 'rDNS Lookup Failed', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.loop_respond(421, msg || 'rDNS Temporary Failure')
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'rDNS Temporary Failure', () => {
                    this.disconnect()
                })
                break
            default:
                // BUG: dns.reverse throws on invalid input (and sometimes valid
                // input nodejs/node#47847). Also throws when empty results
                try {
                    dns.reverse(this.remote.ip, (err, domains) => {
                        this.rdns_response(err, domains)
                    })
                } catch (err) {
                    this.rdns_response(err, [])
                }
        }
    }
    _rdns_host(name) {
        if (is_hostname_or_ip(name)) return name
        if (name) this.loginfo(`ignoring invalid rDNS name: "${utils.sanitize(name, { replacement: '?' })}"`)
        return 'Unknown'
    }
    rdns_response(err, domains) {
        if (err) {
            switch (err.code) {
                case dns.NOTFOUND:
                    this.set('remote', 'host', 'NXDOMAIN')
                    break
                default:
                    this.set('remote', 'host', 'DNSERROR')
                    break
            }
        } else {
            this.set('remote', 'host', this._rdns_host(domains[0]))
            this.results.add({ name: 'remote' }, this.remote)
        }
        this.set('remote', 'info', this.remote.info || this.remote.host)
        plugins.run_hooks('connect', this)
    }
    is_unknown_auth_mechanism() {
        const offered = this.notes.allowed_auth_methods
        const mechanism = /^AUTH +(\S+)/i.exec(this.current_line ?? '')?.[1].toUpperCase()
        return Boolean(offered && mechanism && !offered.includes(mechanism))
    }
    unrecognized_command_respond(retval, msg) {
        // an error reply ends an AUTH exchange, or the next command would be read as SASL data
        if (retval !== constants.ok && this.notes.authenticating) this.notes.authenticating = false
        switch (retval) {
            case constants.ok:
                // response already sent, cool...
                break
            case constants.next_hook:
                plugins.run_hooks(msg, this)
                break
            case constants.deny:
                this.respond(500, msg || 'Unrecognized command')
                break
            case constants.denydisconnect:
            case constants.denysoftdisconnect:
                this.respond(retval === constants.denydisconnect ? 521 : 421, msg || 'Unrecognized command', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                // RFC 4954 §6: the credentials were never judged, e.g. the hook timed out
                if (this.#auth_line) {
                    this.respond(454, msg || '4.7.0 Temporary authentication failure')
                    break
                }
            // falls through
            default:
                this.errors++
                // RFC 5321 §3.5.2: EXPN is a known command Haraka doesn't implement
                if (/^EXPN\b/i.test(this.current_line ?? '')) {
                    return this.respond(502, msg || 'Command not implemented')
                }
                // RFC 4954 §4. Here, not in auth_base, so any plugin can provide a mechanism
                if (retval === constants.cont && this.is_unknown_auth_mechanism()) {
                    return this.respond(504, msg || '5.5.4 Unrecognized authentication type')
                }
                this.respond(500, msg || 'Unrecognized command')
        }
    }
    connect_respond(retval, msg) {
        // RFC 5321 Section 4.3.2 states that the only valid SMTP codes here are:
        // 220 = Service ready
        // 554 = Transaction failed (no SMTP service here)
        // 421 = Service shutting down and closing transmission channel
        switch (retval) {
            case constants.deny:
                this.loop_respond(554, msg || 'Your mail is not welcome here')
                break
            case constants.denydisconnect:
            case constants.disconnect:
                this.respond(554, msg || 'Your mail is not welcome here', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.loop_respond(421, msg || 'Come back later')
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'Come back later', () => {
                    this.disconnect()
                })
                break
            default: {
                let greeting
                if (cfg.message.greeting?.length) {
                    // RFC5321 section 4.2
                    // Hostname/domain should appear after the 220
                    greeting = [...cfg.message.greeting]
                    greeting[0] = `${this.local.host} ESMTP ${greeting[0]}`
                    if (cfg.uuid.banner_chars) {
                        greeting[0] += ` (${this.uuid.slice(0, cfg.uuid.banner_chars)})`
                    }
                } else {
                    greeting = `${this.local.host} ESMTP ${this.local.info} ready`
                    if (cfg.uuid.banner_chars) {
                        greeting += ` (${this.uuid.slice(0, cfg.uuid.banner_chars)})`
                    }
                }
                this.respond(220, msg || greeting)
            }
        }
    }
    get_remote(prop) {
        const literal = address_literal(this.remote.ip)
        switch (this.remote[prop]) {
            case 'NXDOMAIN':
            case 'DNSERROR':
            case '':
            case undefined:
            case null:
                return literal
            default:
                return `${this.remote[prop]} ${literal}`
        }
    }
    helo_respond(retval, msg) {
        switch (retval) {
            case constants.deny:
                this.respond(550, msg || 'HELO denied', () => {
                    this.set('hello', 'verb', null)
                    this.set('hello', 'host', null)
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg || 'HELO denied', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg || 'HELO denied', () => {
                    this.set('hello', 'verb', null)
                    this.set('hello', 'host', null)
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'HELO denied', () => {
                    this.disconnect()
                })
                break
            default:
                // RFC5321 section 4.1.1.1
                // Hostname/domain should appear after 250
                this.respond(250, `${this.local.host} Hello ${this.get_remote('host')}, ${cfg.message.helo}`)
        }
    }
    ehlo_respond(retval, msg) {
        switch (retval) {
            case constants.deny:
                this.respond(550, msg || 'EHLO denied', () => {
                    this.set('hello', 'verb', null)
                    this.set('hello', 'host', null)
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg || 'EHLO denied', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg || 'EHLO denied', () => {
                    this.set('hello', 'verb', null)
                    this.set('hello', 'host', null)
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'EHLO denied', () => {
                    this.disconnect()
                })
                break
            default: {
                // RFC5321 section 4.1.1.1
                // Hostname/domain should appear after 250

                const response = [
                    `${this.local.host} Hello ${this.get_remote('host')}, ${cfg.message.helo}`,
                    'PIPELINING',
                    '8BITMIME',
                ]

                if (cfg.main.smtputf8) response.push('SMTPUTF8')

                response.push(`SIZE ${cfg.max.bytes}`)

                this.capabilities = response

                plugins.run_hooks('capabilities', this)
                this.esmtp = true
            }
        }
    }
    capabilities_respond() {
        this.respond(250, this.capabilities)
    }
    quit_respond(retval, msg) {
        this.respond(221, msg || `${this.local.host} ${cfg.message.close}`, () => {
            this.disconnect()
        })
    }
    vrfy_respond(retval, msg) {
        switch (retval) {
            case constants.deny:
                this.respond(550, msg || 'Access Denied')
                break
            case constants.denydisconnect:
                this.respond(550, msg || 'Access Denied', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg || 'Lookup Failed')
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'Lookup Failed', () => {
                    this.disconnect()
                })
                break
            case constants.ok:
                this.respond(250, msg || 'User OK')
                break
            default:
                this.respond(252, "Just try sending a mail and we'll see how it turns out...")
        }
    }
    noop_respond(retval, msg) {
        switch (retval) {
            case constants.deny:
                this.respond(500, msg || 'Stop wasting my time')
                break
            case constants.denydisconnect:
                this.respond(500, msg || 'Stop wasting my time', () => {
                    this.disconnect()
                })
                break
            default:
                this.respond(250, 'OK')
        }
    }
    rset_respond() {
        this.respond(250, 'OK', () => {
            this.reset_transaction()
        })
    }
    mail_respond(retval, msg) {
        if (!this.transaction) {
            this.logerror('mail_respond found no transaction!')
            return
        }
        const sender = this.transaction.mail_from
        const dmsg = `sender ${sender.format()}`
        this.lognotice(dmsg, {
            code: constants.translate(retval),
            msg: msg || '',
        })

        const store_results = (action) => {
            let addr = sender.format()
            if (addr.length > 2) {
                // all but null sender
                addr = addr.slice(1, -1) // trim off < >
            }
            this.transaction.results.add(
                { name: 'mail_from' },
                {
                    action,
                    code: constants.translate(retval),
                    address: addr,
                },
            )
        }

        switch (retval) {
            case constants.deny:
                this.respond(550, msg || `${dmsg} denied`, () => {
                    store_results('reject')
                    this.reset_transaction()
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg || `${dmsg} denied`, () => {
                    store_results('reject')
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg || `${dmsg} denied`, () => {
                    store_results('tempfail')
                    this.reset_transaction()
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || `${dmsg} denied`, () => {
                    store_results('tempfail')
                    this.disconnect()
                })
                break
            default:
                store_results('accept')
                this.respond(250, msg || `${dmsg} OK`)
        }
    }
    rcpt_incr(rcpt, action, msg, retval, target) {
        this.transaction.rcpt_count[action]++
        this.rcpt_count[action]++

        const { recipient: history = [] } = this.transaction.results.get('rcpt_to') ?? {}
        const max = max_rcpts()
        if (max && history.length >= this.transaction.rcpt_to.length + max) return

        const addr = rcpt.format()
        const recipient = {
            address: addr.slice(1, -1),
            action,
        }
        if (target) recipient.target = target.address

        if (msg && action !== 'accept') {
            if (typeof msg === 'object' && msg.constructor.name === 'DSN') {
                recipient.msg = msg.reply
                recipient.code = msg.code
            } else {
                recipient.msg = msg
                recipient.code = constants.translate(retval)
            }
        }

        this.transaction.results.push({ name: 'rcpt_to' }, { recipient })
    }
    rcpt_ok_respond(retval, msg) {
        if (!this.transaction) {
            this.results.add(this, {
                err: 'rcpt_ok_respond found no transaction',
            })
            return
        }
        if (!msg) msg = this.last_rcpt_msg
        const rcpt = this.rcpt_requested()
        const dmsg = `recipient ${rcpt.format()}`
        // Log OK instead of CONT as this hook only runs if hook_rcpt returns OK
        this.lognotice(dmsg, {
            code: constants.translate(retval === constants.cont ? constants.ok : retval),
            msg: msg || '',
            sender: this.transaction.mail_from.address,
        })
        switch (retval) {
            case constants.deny:
                this.respond(550, msg || `${dmsg} denied`, () => {
                    this.rcpt_unwind()
                    this.rcpt_incr(rcpt, 'reject', msg, retval)
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg || `${dmsg} denied`, () => {
                    this.rcpt_incr(rcpt, 'reject', msg, retval)
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg || `${dmsg} denied`, () => {
                    this.rcpt_unwind()
                    this.rcpt_incr(rcpt, 'tempfail', msg, retval)
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || `${dmsg} denied`, () => {
                    this.rcpt_incr(rcpt, 'tempfail', msg, retval)
                    this.disconnect()
                })
                break
            default:
                this.respond(250, msg || `${dmsg} OK`, () => {
                    if (!this.rcpt_group) this.rcpt_drop_duplicate()
                    this.rcpt_incr(rcpt, 'accept', msg, retval)
                })
        }
    }
    rcpt_drop_duplicate() {
        const rcpt_to = this.transaction.rcpt_to
        const key = address_key(rcpt_to.at(-1))
        if (rcpt_to.slice(0, -1).some((r) => address_key(r) === key)) rcpt_to.pop()
    }
    rcpt_respond(retval, msg, params, plugin) {
        const targets = retval === constants.ok ? as_targets(msg) : undefined
        // RFC 5321 §4.5.1: MUST accept <Postmaster> with no domain, even when no plugin vouches for it
        if (retval === constants.cont && (this.relaying || this.#postmaster_rcpt)) {
            retval = constants.ok
        }

        if (!this.transaction) {
            this.results.add(this, {
                err: 'rcpt_respond found no transaction',
            })
            return
        }
        const dropped = this.transaction.rcpt_to.length <= this.rcpt_slot
        // a refusal stands even when the plugin also removed the recipient
        if (dropped && !refusals.has(retval)) return this.rcpt_dropped(params[0])
        const hook_rcpt = dropped ? params[0] : this.transaction.rcpt_to.at(-1)

        if (targets) return this.rcpt_expand(targets, plugin)

        let reply = msg
        let target
        if (this.rcpt_group) {
            if (retval === constants.ok) return this.rcpt_next_target()
            target = hook_rcpt
            // the reply names the client's recipient, so a target's reply would reveal it
            reply = undefined
        }

        const rcpt = this.rcpt_group?.rcpt ?? hook_rcpt
        const dmsg = `recipient ${rcpt.format()}`
        if (!rcpt_replies.has(retval)) {
            // the client gets a 550, so the log and results say DENY
            if (retval !== constants.cont) this.logalert('No plugin determined if relaying was allowed')
            retval = constants.deny
            reply = `I cannot deliver mail for ${rcpt.format()}`
            if (!target) msg = reply
        }
        if (retval !== constants.ok) {
            this.lognotice(dmsg, {
                code: constants.translate(retval),
                msg: msg || '',
                sender: this.transaction.mail_from.address,
                ...(target && { target: target.address }),
            })
        }
        switch (retval) {
            case constants.deny:
                this.respond(550, reply || `${dmsg} denied`, () => {
                    this.rcpt_unwind()
                    this.rcpt_incr(rcpt, 'reject', msg, retval, target)
                })
                break
            case constants.denydisconnect:
                this.respond(550, reply || `${dmsg} denied`, () => {
                    this.rcpt_incr(rcpt, 'reject', msg, retval, target)
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, reply || `${dmsg} denied`, () => {
                    this.rcpt_unwind()
                    this.rcpt_incr(rcpt, 'tempfail', msg, retval, target)
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, reply || `${dmsg} denied`, () => {
                    this.rcpt_incr(rcpt, 'tempfail', msg, retval, target)
                    this.disconnect()
                })
                break
            case constants.ok:
                this.rcpt_accepted(reply)
                break
        }
    }
    rcpt_expand(targets, plugin) {
        const rcpt_to = this.transaction.rcpt_to
        const expanded = rcpt_to.pop()
        this.rcpt_group ??= {
            rcpt: expanded,
            params: this.rcpt_params,
            start: rcpt_to.length,
            pending: [],
            queued: 0,
            seen: new Set(),
            accepted: new Set(rcpt_to.map(address_key)),
        }
        const group = this.rcpt_group
        if (targets.includes(null)) {
            return this.rcpt_expand_refused(451, `${plugin?.name} answered with an invalid target`)
        }

        const key = address_key(expanded)
        group.seen.add(key)
        const next = []
        for (const target of targets) {
            const k = address_key(target)
            if (group.accepted.has(k)) {
                group.covered = true
            } else if (k === key && !next.some((n) => n.skip)) {
                // an alias that includes itself keeps the mailbox: the plugins that
                // expanded it don't see it again, and the rest check it as usual
                next.push({ target, skip: new Set([...(group.current?.skip ?? []), plugin?.name]) })
            } else if (!group.seen.has(k)) {
                group.seen.add(k)
                next.push({ target })
            }
        }

        group.queued += next.length
        const configured = Number(cfg.max.rcpt_targets)
        const max = Number.isInteger(configured) && configured >= 0 ? configured : 5
        if (group.queued > max) return this.rcpt_expand_refused(451, `expands to more than ${max} targets`)

        group.pending.unshift(...next)
        this.rcpt_next_target()
    }
    rcpt_next_target() {
        const group = this.rcpt_group
        // a queued target can expand or duplicate another, so only a retained one counts
        const max = max_rcpts()
        if (max && this.transaction.rcpt_to.length > max) {
            return this.rcpt_expand_refused(452, `expands past ${max} recipients`, '4.5.3 Too many recipients')
        }
        const item = group.pending.shift()
        if (item) {
            group.current = item
            this.rcpt_slot = this.transaction.rcpt_to.push(item.target) - 1
            const select = item.skip ? (name) => !item.skip.has(name) : undefined
            return plugins.run_hooks('rcpt', this, [item.target, group.params], select)
        }
        if (this.transaction.rcpt_to.length > group.start || group.covered) return this.rcpt_accepted()
        this.rcpt_expand_refused(550, 'expands to no targets')
    }
    rcpt_dropped(rcpt) {
        const reason = 'a rcpt plugin removed the recipient without replacing it'
        if (this.rcpt_group) return this.rcpt_expand_refused(451, reason)
        this.logerror(reason)
        this.respond(451, 'Requested action aborted: local error in processing', () => {
            this.rcpt_incr(rcpt, 'tempfail', reason, constants.denysoft)
        })
    }
    rcpt_expand_refused(code, reason, reply) {
        const { rcpt } = this.rcpt_group
        const retval = code >= 500 ? constants.deny : constants.denysoft
        reply ??=
            code >= 500 ? `I cannot deliver mail for ${rcpt.format()}` : `Local error with ${rcpt.format()}, try later`
        this.lognotice(`recipient ${rcpt.format()}`, {
            code: constants.translate(retval),
            msg: reason,
            sender: this.transaction.mail_from.address,
        })
        this.respond(code, reply, () => {
            this.rcpt_unwind()
            this.rcpt_incr(rcpt, code >= 500 ? 'reject' : 'tempfail', reason, retval)
        })
    }
    rcpt_accepted(msg) {
        this.last_rcpt_msg = msg
        plugins.run_hooks('rcpt_ok', this, this.rcpt_requested())
    }
    // the recipient the client sent, which an expansion replaces in rcpt_to
    rcpt_requested() {
        return this.rcpt_group?.rcpt ?? this.transaction.rcpt_to.at(-1)
    }
    rcpt_unwind() {
        this.transaction.rcpt_to.splice(this.rcpt_group?.start ?? this.rcpt_slot)
    }
    /////////////////////////////////////////////////////////////////////////////
    // HAProxy support

    _clear_proxy_timer() {
        if (this.proxy.timer) {
            clearTimeout(this.proxy.timer)
            this.proxy.timer = null
        }
    }

    apply_proxy(proxy) {
        this._clear_proxy_timer()
        this.proxy.applied = true

        const { proto, src_ip, src_port, dst_ip, dst_port } = proxy
        const proxy_ip = proxy.proxy_ip || this.remote.ip

        // Apply changes
        this.loginfo('HAProxy', {
            proto,
            src_ip: `${new net_utils.Endpoint({ host: src_ip, port: src_port })}`,
            dst_ip: `${new net_utils.Endpoint({ host: dst_ip, port: dst_port })}`,
        })

        this.notes.proxy = {
            type: 'haproxy',
            proto,
            src_ip,
            src_port,
            dst_ip,
            dst_port,
            proxy_ip,
        }

        this.reset_transaction(() => {
            this.set('proxy.ip', proxy_ip)
            this.set('proxy.type', 'haproxy')
            this.relaying = false
            this.set('local.ip', dst_ip)
            this.set('local.port', parseInt(dst_port, 10))
            this.set('remote.ip', src_ip)
            this.set('remote.port', parseInt(src_port, 10))
            this.set('remote.host', null)
            this.set('hello.host', null)
            this.results.add({ name: 'local' }, this.local)
            this.results.add({ name: 'remote' }, this.remote)
            plugins.run_hooks('connect_init', this)
        })
    }

    cmd_proxy(line) {
        if (!this.proxy.allowed) {
            this.respond(421, `PROXY not allowed from ${this.remote.ip}`)
            return this.disconnect()
        }

        // the PROXY header is a one-shot handshake from the trusted proxy; a later
        // PROXY line was sent by the client through the TCP tunnel
        if (this.proxy.applied) {
            this.respond(421, 'PROXY already applied')
            return this.disconnect()
        }

        const proxy = net_utils.parse_proxy_line(line)
        if (!proxy) {
            this.respond(421, 'Invalid PROXY format')
            return this.disconnect()
        }

        this.apply_proxy(proxy)
    }
    /////////////////////////////////////////////////////////////////////////////
    // SMTP Commands

    cmd_internalcmd(line) {
        if (!this.remote.every_hop_local) {
            return this.respond(501, 'INTERNALCMD not allowed remotely')
        }
        const results = String(line).split(/ +/)
        if (/key:/.test(results[0])) {
            const internal_key = config.get('internalcmd_key')
            if (results[0] != `key:${internal_key}`) {
                return this.respond(501, 'Invalid internalcmd_key - check config')
            }
            results.shift()
        } else if (config.get('internalcmd_key')) {
            return this.respond(501, 'Missing internalcmd_key - check config')
        }

        // Now send the internal command to the master process
        const command = results.shift()
        if (!command) {
            return this.respond(501, 'No command given')
        }

        Server.sendToMaster(command, results)
        return this.respond(250, 'Command sent for execution. Check Haraka logs for results.')
    }
    cmd_helo(line) {
        return this._hello('HELO', line)
    }
    cmd_ehlo(line) {
        return this._hello('EHLO', line)
    }
    _hello(verb, line) {
        let host = String(line).split(/ +/)[0]
        if (!host) {
            return this.respond(501, `${verb} requires domain/address - see RFC-2821 4.1.1.1`)
        }
        if (!is_hostname_or_ip(host)) {
            this.results.add({ name: 'helo' }, { fail: 'invalid_host' })
            // broken MUA settings send URLs or addresses here; MAIL needs AUTH on submission ports (RFC 6409 §4.3)
            if (![587, 465].includes(this.local.port)) {
                return this.respond(501, `${verb} syntax error - see RFC-2821 4.1.1.1`)
            }
            this.loginfo(`ignoring invalid ${verb} name: "${utils.sanitize(host, { replacement: '?' })}"`)
            host = address_literal(this.remote.ip)
        }

        this.reset_transaction(() => {
            // cmd_mail sets binary for a HELO session
            this.encoding = 'utf8'
            if (verb === 'HELO') {
                this.esmtp = false
                this.capabilities = []
            }
            this.set('hello', 'verb', verb)
            this.set('hello', 'host', host)
            this.results.add({ name: 'helo' }, this.hello)
            plugins.run_hooks(verb.toLowerCase(), this, host)
        })
    }
    cmd_quit(args) {
        // RFC 5321 Section 4.3.2
        // QUIT does not accept arguments
        if (args) {
            return this.respond(501, 'Syntax error')
        }
        plugins.run_hooks('quit', this)
    }
    cmd_rset(args) {
        // RFC 5321 Section 4.3.2
        // RSET does not accept arguments
        if (args) {
            return this.respond(501, 'Syntax error')
        }
        plugins.run_hooks('rset', this)
    }
    cmd_vrfy(line) {
        if (!line?.trim()) {
            this.errors++
            return this.respond(501, 'Syntax: VRFY <string>')
        }
        // only supported via plugins
        plugins.run_hooks('vrfy', this, [line.trim()])
    }
    cmd_noop() {
        plugins.run_hooks('noop', this)
    }
    cmd_help() {
        this.respond(214, 'See https://haraka.github.io')
    }
    cmd_mail(line) {
        if (!this.hello.host) {
            this.errors++
            return this.respond(503, 'Use EHLO/HELO before MAIL')
        }
        // RFC 5321 §4.1.4: a server that refuses an out-of-order command MUST
        // stay in the same state, so the open transaction survives.
        if (this.transaction) {
            this.errors++
            return this.respond(503, 'Nested MAIL command')
        }
        // RFC 6409 §4.3, RFC 4954 §6
        if (!this.relaying && [587, 465].includes(this.local.port)) {
            this.errors++
            return this.respond(530, '5.7.0 Authentication required')
        }

        let results
        try {
            results = rfc1869.parse('mail', line, !this.relaying && cfg.main.strict_rfc1869)
        } catch (err) {
            this.errors++
            if (err.stack) {
                this.lognotice(err.stack.split(/\n/)[0])
            } else {
                this.logerror(err)
            }
            // Explicitly handle out-of-disk space errors
            if (err.code === 'ENOSPC') {
                return this.respond(452, 'Internal Server Error')
            } else {
                return this.respond(501, ['Command parsing failed', err])
            }
        }

        let from
        const from_raw = results.shift()
        try {
            from = new Address(from_raw, { postel: cfg.main.postel })
        } catch (err) {
            const msg = `Invalid MAIL FROM address ${utils.sanitize(from_raw)}: ${err.message}`
            this.lognotice(msg)
            return this.respond(501, msg)
        }

        // The parser accepts a bare <postmaster>, which RFC 5321 §4.1.1.3 allows only
        // in RCPT TO; a reverse-path (§4.1.2) must be <> or carry a domain.
        if (!from.isNull() && !from.host) {
            const msg = `Invalid MAIL FROM address ${utils.sanitize(from_raw)}: a domain is required`
            this.lognotice(msg)
            return this.respond(501, msg)
        }

        // Get rest of key=value pairs
        const params = {}
        for (const param of results) {
            const kv = param.match(/^([^=]+)(?:=(.+))?$/)
            if (kv) params[kv[1].toUpperCase()] = kv[2] || null
        }

        // Parameters are only valid if EHLO was sent
        if (!this.esmtp && Object.keys(params).length > 0) {
            return this.respond(555, 'Invalid command parameters')
        }
        const param_error = this.param_error('mail', params)
        if (param_error) {
            this.errors++
            return this.respond(...param_error)
        }

        // Handle SIZE extension
        if (params?.SIZE && params.SIZE > 0) {
            if (cfg.max.bytes > 0 && params.SIZE > cfg.max.bytes) {
                return this.respond(552, 'Message too big!')
            }
        }

        this.init_transaction()
            .then(() => {
                this.transaction.mail_from = from
                if (this.hello.verb == 'HELO') {
                    this.transaction.encoding = 'binary'
                    this.encoding = 'binary'
                }
                plugins.run_hooks('mail', this, [from, params])
            })
            .catch((err) => this.internal_error('cmd_mail', err))
    }
    cmd_rcpt(line) {
        if (!this.transaction || !this.transaction.mail_from) {
            this.errors++
            return this.respond(503, 'Use MAIL before RCPT')
        }

        let results
        try {
            results = rfc1869.parse('rcpt', line, cfg.main.strict_rfc1869 && !this.relaying)
        } catch (err) {
            this.errors++
            if (err.stack) {
                this.lognotice(err.stack.split(/\n/)[0])
            } else {
                this.logerror(err)
            }
            // Explicitly handle out-of-disk space errors
            if (err.code === 'ENOSPC') {
                return this.respond(452, 'Internal Server Error')
            } else {
                return this.respond(501, ['Command parsing failed', err])
            }
        }

        let recip
        const recip_raw = results.shift()
        try {
            recip = new Address(recip_raw, { postel: cfg.main.postel })
        } catch (err) {
            const msg = `Invalid RCPT TO address ${utils.sanitize(recip_raw)}: ${err.message}`
            this.lognotice(msg)
            return this.respond(501, msg)
        }

        this.#postmaster_rcpt = !recip.host && recip.user?.toLowerCase() === 'postmaster'
        if (this.#postmaster_rcpt) {
            const postmaster = String(cfg.main.postmaster || `postmaster@${this.local.host}`).replace(/^<(.*)>$/, '$1')
            try {
                recip = new Address(`<${postmaster}>`)
            } catch (err) {
                this.logerror(`connection.ini postmaster=${postmaster} is invalid: ${err.message}`)
                return this.respond(451, 'Requested action aborted: local error in processing')
            }
        }

        // Get rest of key=value pairs
        const params = {}
        for (const param of results) {
            const kv = param.match(/^([^=]+)(?:=(.+))?$/)
            if (kv) params[kv[1].toUpperCase()] = kv[2] || null
        }

        // Parameters are only valid if EHLO was sent
        if (!this.esmtp && Object.keys(params).length > 0) {
            return this.respond(555, 'Invalid command parameters')
        }
        const param_error = this.param_error('rcpt', params)
        if (param_error) {
            this.errors++
            return this.respond(...param_error)
        }

        const max = max_rcpts()
        if (max && this.transaction.rcpt_to.length >= max) {
            this.transaction.rcpt_count.tempfail++
            this.rcpt_count.tempfail++
            return this.respond(452, '4.5.3 Too many recipients')
        }

        this.rcpt_slot = this.transaction.rcpt_to.push(recip) - 1
        this.rcpt_group = null
        this.rcpt_params = params
        plugins.run_hooks('rcpt', this, [recip, params])
    }
    received_line() {
        let smtp = this.hello.verb === 'EHLO' ? 'ESMTP' : 'SMTP'
        // Implement RFC3848
        if (this.tls.enabled) smtp += 'S'
        if (this.authheader) smtp += 'A'

        let sslheader

        if (this.get('tls.cipher.version')) {
            // standardName appeared in Node.js v12.16 and v13.4
            // RFC 8314
            sslheader = `tls ${this.tls.cipher.standardName || this.tls.cipher.name}`
        }

        let received_header = `from ${this.hello.host} (${this.get_remote('info')})\r
\tby ${this.local.host} (${this.local.info}) with ${smtp} id ${this.transaction.uuid}\r
\t(envelope-from ${this.transaction.mail_from.format().replace(/[()\\]/g, '\\$&')})`

        if (sslheader) received_header += `\r\n\t${sslheader.replace(/\r?\n\t?$/, '')}`

        // Does not follow RFC 5321 section 4.4 grammar
        if (this.authheader) received_header += ` ${this.authheader.replace(/\r?\n\t?$/, '')}`

        received_header += `;\r\n\t${utils.date_to_str(new Date())}`

        return received_header
    }
    auth_results(message) {
        // https://datatracker.ietf.org/doc/rfc7001/
        const has_tran = !!this.transaction?.notes

        // initialize connection note
        if (!this.notes.authentication_results) {
            this.notes.authentication_results = []
        }

        // initialize transaction note, if possible
        if (has_tran === true && !this.transaction.notes.authentication_results) {
            this.transaction.notes.authentication_results = []
        }

        // Strip CR/LF and other control chars: an attacker-influenced
        // value (e.g. a failed AUTH username, see auth_base) must not be
        // able to inject extra header lines into Authentication-Results.
        // The legitimate folding (;\r\n\t) is added by the join below.
        // if message, store it in the appropriate note
        if (message) {
            if (has_tran === true) {
                this.transaction.notes.authentication_results.push(utils.sanitize(message))
            } else {
                this.notes.authentication_results.push(utils.sanitize(message))
            }
        }

        // assemble the new header
        let header = [utils.sanitize(this.local.host), ...this.notes.authentication_results]
        if (has_tran === true) {
            header = [...header, ...this.transaction.notes.authentication_results]
        }
        if (header.length === 1) return '' // no results
        return header.join(';\r\n\t')
    }
    auth_results_clean() {
        // move any existing Auth-Res headers to Original-Auth-Res headers
        // http://tools.ietf.org/html/draft-kucherawy-original-authres-00.html
        const ars = this.transaction.header.get_all('Authentication-Results')
        if (ars.length === 0) return

        for (const element of ars) {
            this.transaction.add_header('Original-Authentication-Results', element)
        }
        this.transaction.remove_header('Authentication-Results')
        this.logdebug('Authentication-Results moved to Original-Authentication-Results')
    }
    cmd_data(args) {
        // RFC 5321 Section 4.3.2
        // DATA does not accept arguments
        if (args) {
            this.errors++
            return this.respond(501, 'Syntax error')
        }
        if (!this.transaction) {
            this.errors++
            return this.respond(503, 'MAIL required first')
        }
        if (!this.transaction.rcpt_to.length) {
            if (this.pipelining) {
                return this.respond(554, 'No valid recipients')
            }
            this.errors++
            return this.respond(503, 'RCPT required first')
        }

        if (cfg.headers.add_received) {
            this.transaction.add_data(Buffer.from(`Received: ${this.received_line()}\r\n`))
        }
        plugins.run_hooks('data', this)
    }
    data_respond(retval, msg) {
        let cont = 0
        switch (retval) {
            case constants.deny:
                this.respond(554, msg || 'Message denied', () => {
                    this.reset_transaction()
                })
                break
            case constants.denydisconnect:
                this.respond(554, msg || 'Message denied', () => {
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(451, msg || 'Message denied', () => {
                    this.reset_transaction()
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'Message denied', () => {
                    this.disconnect()
                })
                break
            default:
                cont = 1
        }
        if (!cont) return

        // We already checked for MAIL/RCPT in cmd_data
        this.respond(354, 'go ahead, make my day', () => {
            // OK... now we get the data
            this.state = states.DATA
            this.transaction.data_bytes = 0
        })
    }
    accumulate_data(line) {
        this.transaction.data_bytes += line.length
        line = collapse_trailing_crs(line)

        // Look for .\r\n
        if (line.length === 3 && line[0] === 0x2e && line[1] === 0x0d && line[2] === 0x0a) {
            this.data_done()
            return
        }

        // Look for .\n
        if (line.length === 2 && line[0] === 0x2e && line[1] === 0x0a) {
            this.lognotice('Client sent bare line-feed - .\\n rather than .\\r\\n')
            this.respond(451, 'Bare line-feed; see https://haraka.github.io/barelf/', () => {
                this.disconnect()
            })
            return
        }

        // The line stream also splits on a bare LF, so <LF>.<CRLF> would end DATA here
        // while a CRLF-only peer forwards the same bytes as content (SMTP smuggling).
        if (line[line.length - 1] === 0x0a && line[line.length - 2] !== 0x0d) {
            this.lognotice('Client sent bare line-feed inside DATA')
            this.respond(451, 'Bare line-feed; see https://haraka.github.io/barelf/', () => {
                this.disconnect()
            })
            return
        }

        // A peer that ends lines on a lone CR reads <CR>.<CRLF> as end-of-DATA, while
        // Haraka would forward it as content (SMTP smuggling). RFC 5321 §2.3.8.
        const cr = line.indexOf(0x0d)
        if (cr !== -1 && cr !== line.length - 2) {
            this.lognotice('Client sent bare carriage-return inside DATA')
            this.respond(451, 'Bare carriage-return not allowed', () => {
                this.disconnect()
            })
            return
        }

        // A peer that drops NULs reads <NUL>.<CRLF> as end-of-DATA, while Haraka forwards
        // it unstuffed as content (SMTP smuggling). NUL is legal only with BINARYMIME,
        // which needs BDAT. RFC 5322 §2.3, RFC 6152, RFC 3030.
        if (line.includes(0x00)) {
            this.lognotice('Client sent NUL inside DATA')
            this.respond(554, 'NUL not allowed in message content', () => {
                this.disconnect()
            })
            return
        }

        // Stop accumulating data as we're going to reject at dot.
        if (cfg.max.bytes && this.transaction.data_bytes > cfg.max.bytes) {
            return
        }

        if (this.transaction.mime_part_count >= cfg.max.mime_parts) {
            this.logcrit('Possible DoS attempt - too many MIME parts')
            this.respond(554, 'Transaction failed due to too many MIME parts', () => {
                this.disconnect()
            })
            return
        }

        this.transaction.add_data(line)
    }
    data_done() {
        // Soft pause: keep reading the socket so a command pipelined after the
        // terminator lands in current_data. A hard client.pause() would leave it
        // in the kernel queue, invisible to a buffer check. PAUSE_DATA still stops
        // it being processed until resume().
        if (this.state !== states.PAUSE_DATA) this.prev_state = this.state
        this.state = states.PAUSE_DATA
        this.awaiting_data_reply = true
        this.totalbytes += this.transaction.data_bytes

        // Check message size limit
        if (cfg.max.bytes && this.transaction.data_bytes > cfg.max.bytes) {
            this.lognotice(`Incoming message exceeded max size of ${cfg.max.bytes}`)
            return plugins.run_hooks('max_data_exceeded', this)
        }

        // Check max received headers count
        if (this.transaction.header.get_all('received').length > cfg.headers.max_received) {
            this.logerror('Incoming message had too many Received headers')
            this.respond(550, 'Too many received headers - possible mail loop', () => {
                this.reset_transaction()
            })
            return
        }

        // Warn if we hit the maximum parsed header lines limit
        if (this.transaction.header_lines.length >= cfg.headers.max_lines) {
            this.logwarn(`Incoming message reached maximum parsing limit of ${cfg.headers.max_lines} header lines`)
        }

        if (cfg.headers.clean_auth_results) {
            this.auth_results_clean() // rename old A-R headers
        }
        const ar_field = this.auth_results() // assemble new one
        if (ar_field) {
            this.transaction.add_header('Authentication-Results', ar_field)
        }

        this.transaction.end_data().then(
            () => {
                // the client may have disconnected while the message was stored
                if (!this.transaction) return
                // Record the start time of this hook as we can't take too long
                // as the client will typically hang up after 2 to 3 minutes
                // despite the RFC mandating that 10 minutes should be allowed.
                this.transaction.data_post_start = Date.now()
                plugins.run_hooks('data_post', this)
            },
            (err) => {
                // the message stream's 'error' listener has answered a failed spool write
                if (!this.transaction || this.state >= states.DISCONNECTING) {
                    this.logdebug(`end_data failed: ${err.message}`)
                    return
                }
                this.internal_error('end_data', err)
            },
        )
    }
    data_post_respond(retval, msg) {
        if (!this.transaction) return
        this.transaction.data_post_delay = (Date.now() - this.transaction.data_post_start) / 1000
        const mid = utils.sanitize(this.transaction.header.get('Message-ID') || '', { replacement: ' ' }).trim()
        this.lognotice('message', {
            mid,
            size: this.transaction.data_bytes,
            rcpts: `${this.transaction.rcpt_count.accept}/${this.transaction.rcpt_count.tempfail}/${this.transaction.rcpt_count.reject}`,
            delay: this.transaction.data_post_delay,
            code: constants.translate(retval),
            msg: msg || '',
        })
        const ar_field = this.auth_results() // assemble A-R header
        if (ar_field) {
            this.transaction.remove_header('Authentication-Results')
            this.transaction.add_leading_header('Authentication-Results', ar_field)
        }
        switch (retval) {
            case constants.deny:
                this.respond(550, msg || 'Message denied', () => {
                    this.msg_count.reject++
                    this.transaction.msg_status = 'rejected'
                    this.reset_transaction(() => this.resume())
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg || 'Message denied', () => {
                    this.msg_count.reject++
                    this.transaction.msg_status = 'rejected'
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg || 'Message denied temporarily', () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.reset_transaction(() => this.resume())
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg || 'Message denied temporarily', () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.disconnect()
                })
                break
            default:
                if (this.relaying) {
                    plugins.run_hooks('queue_outbound', this)
                } else {
                    plugins.run_hooks('queue', this)
                }
        }
    }
    max_data_exceeded_respond(retval) {
        // TODO: Maybe figure out what to do with other return codes
        this.respond(retval === constants.denysoft ? 450 : 552, 'Message too big!', () => {
            this.reset_transaction()
        })
    }
    queue_msg(retval, msg) {
        if (msg) {
            if (typeof msg === 'object' && msg.constructor.name === 'DSN') {
                return msg.reply
            }
            return msg
        }

        switch (retval) {
            case constants.ok:
                return 'Message Queued'
            case constants.deny:
            case constants.denydisconnect:
                return 'Message denied'
            case constants.denysoft:
            case constants.denysoftdisconnect:
                return 'Message denied temporarily'
            default:
                return ''
        }
    }
    store_queue_result(retval, msg) {
        const res_as = { name: 'queue' }
        switch (retval) {
            case constants.ok:
                this.transaction.results.add(res_as, { pass: msg })
                break
            case constants.deny:
            case constants.denydisconnect:
                this.transaction.results.add(res_as, { fail: msg })
                break
            case constants.denysoft:
            case constants.denysoftdisconnect:
                this.transaction.results.add(res_as, { fail: msg, soft: true })
                break
            case constants.cont:
                break
            default:
                this.transaction.results.add(res_as, { msg })
                break
        }
    }
    queue_outbound_respond(retval, msg) {
        if (this.remote.closed) return
        msg = this.queue_msg(retval, msg) || 'Message Queued'
        this.store_queue_result(retval, msg)
        msg = `${msg} (${this.transaction.uuid})`
        if (retval !== constants.ok) {
            this.lognotice('queue', {
                code: constants.translate(retval),
                msg,
            })
        }
        switch (retval) {
            case constants.ok:
                plugins.run_hooks('queue_ok', this, msg)
                break
            case constants.deny:
                this.respond(550, msg, () => {
                    this.msg_count.reject++
                    this.transaction.msg_status = 'rejected'
                    this.reset_transaction(() => this.resume())
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg, () => {
                    this.msg_count.reject++
                    this.transaction.msg_status = 'rejected'
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg, () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.reset_transaction(() => this.resume())
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg, () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.disconnect()
                })
                break
            default:
                outbound.send_trans_email(this.transaction, (retval2, msg2) => {
                    // the client may have disconnected while the message was queued
                    if (!this.transaction) return
                    switch (retval2) {
                        case constants.ok:
                            plugins.run_hooks('queue_ok', this, msg2 || msg)
                            break
                        case constants.deny:
                            this.respond(550, msg2 || this.queue_msg(retval2), () => {
                                this.msg_count.reject++
                                this.transaction.msg_status = 'rejected'
                                this.reset_transaction(() => {
                                    this.resume()
                                })
                            })
                            break
                        case constants.denysoft:
                            // msg2 is an internal Error, already logged by outbound
                            this.respond(451, this.queue_msg(retval2), () => {
                                this.msg_count.tempfail++
                                this.transaction.msg_status = 'deferred'
                                this.reset_transaction(() => this.resume())
                            })
                            break
                        default:
                            this.logerror(`Unrecognized response from outbound layer: ${retval2} : ${msg2}`)
                            this.respond(550, msg2 || 'Internal Server Error', () => {
                                this.msg_count.reject++
                                this.transaction.msg_status = 'rejected'
                                this.reset_transaction(() => {
                                    this.resume()
                                })
                            })
                    }
                })
        }
    }
    queue_respond(retval, msg) {
        msg = this.queue_msg(retval, msg) || 'Queuing declined or disabled, try later'
        this.store_queue_result(retval, msg)
        msg = `${msg} (${this.transaction.uuid})`

        if (retval !== constants.ok) {
            this.lognotice('queue', {
                code: constants.translate(retval),
                msg,
            })
        }
        switch (retval) {
            case constants.ok:
                plugins.run_hooks('queue_ok', this, msg)
                break
            case constants.deny:
                this.respond(550, msg, () => {
                    this.msg_count.reject++
                    this.transaction.msg_status = 'rejected'
                    this.reset_transaction(() => this.resume())
                })
                break
            case constants.denydisconnect:
                this.respond(550, msg, () => {
                    this.msg_count.reject++
                    this.transaction.msg_status = 'rejected'
                    this.disconnect()
                })
                break
            case constants.denysoft:
                this.respond(450, msg, () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.reset_transaction(() => this.resume())
                })
                break
            case constants.denysoftdisconnect:
                this.respond(421, msg, () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.disconnect()
                })
                break
            default:
                this.respond(451, msg, () => {
                    this.msg_count.tempfail++
                    this.transaction.msg_status = 'deferred'
                    this.reset_transaction(() => this.resume())
                })
                break
        }
    }
    queue_ok_respond(retval, msg, params) {
        // This hook is common to both hook_queue and hook_queue_outbound
        // retval and msg are ignored in this hook so we always log OK
        this.lognotice('queue', {
            code: 'OK',
            msg: params || '',
        })

        this.respond(250, params, () => {
            this.msg_count.accept++
            if (this.transaction) this.transaction.msg_status = 'accepted'
            this.reset_transaction(() => this.resume())
        })
    }
}

function max_rcpts() {
    return Number(cfg.max.rcpts ?? 1000)
}

// The domain's case doesn't make two mailboxes.
function address_key(addr) {
    return `${addr.user}@${addr.host}`
}

// A plugin's Address can be another copy of the class (ESM vs CJS), so match the shape.
function is_address(a) {
    return typeof a?.original === 'string' && typeof a.host === 'string'
}

// next(OK, [Address, ...]) from a rcpt hook accepts the recipient as those targets.
// An array of strings is reply text, and an empty array expands to nothing.
// An element that isn't an address becomes null.
function as_targets(msg) {
    if (!Array.isArray(msg)) return
    if (msg.length && !msg.some(is_address)) return
    return msg.map((a) => {
        if (a instanceof Address) return a
        if (!is_address(a)) return null
        try {
            return new Address(a)
        } catch {
            return null
        }
    })
}

logger.add_log_methods(Connection)

const connection = {
    Connection,
    is_hostname_or_ip,
    cfg,
    createConnection: (client, server, cfg) => new Connection(client, server, cfg),
}

export default connection
export { connection as 'module.exports' }
