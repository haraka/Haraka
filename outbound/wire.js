// The client side of an SMTP connection: sends a line, and awaits the reply to it.

import * as utils from '@haraka/utils'

import client_pool from './client_pool.js'
import { OversizedReply, ReplyReader } from '../smtp_reply.js'

// RFC 5321 §4.5.3.2, in seconds. The DATA termination wait is the long one:
// giving up while the server is still accepting the message duplicates it.
const reply_timeouts = { data: 120, dot: 600, quit: 30 }
const default_reply_timeout = 300
const data_block_timeout = 180

const enhanced_code_regexp = /^#?(\d\.\d{1,3}\.\d{1,3})(?:\s(.*)|$)/

// RFC 2034 §4 wants the enhanced code on every line; some servers send it on the first only
function split_enhanced_code(lines) {
    let extc
    const text = lines.map((line) => {
        const matches = enhanced_code_regexp.exec(line)
        if (!matches) return line
        extc = matches[1]
        return matches[2] ?? ''
    })
    return [extc, text]
}

/** The conversation can't go on, and the server hasn't said what becomes of the message. */
export class SessionError extends Error {}

export class Reply {
    constructor(code, extc, lines) {
        this.code = code
        this.extc = extc
        this.lines = lines
        this.text = lines.join(' ')
    }

    get is_permanent() {
        return this.code?.[0] === '5'
    }

    toString() {
        return [this.code, this.extc, this.text].filter((part) => part !== undefined).join(' ')
    }
}

export class Wire {
    #replies = []
    #reader = new ReplyReader()
    #deliver_reply = null
    #failure = null
    #fail
    #command = 'connect'
    #body = null
    #body_cut_short = false
    #quitting = false
    #closed = false

    /** @param {object} log has loginfo, logprotocol, logdata and logcrit */
    constructor(socket, log) {
        this.socket = socket
        this.log = log
        /** @type {Promise<never>} rejects when the connection is lost */
        this.lost = new Promise((_, reject) => (this.#fail = reject))
        this.lost.catch(() => {}) // often nothing awaits it

        for (const event of ['error', 'timeout', 'close', 'end']) socket.removeAllListeners(event)

        socket.setTimeout(default_reply_timeout * 1000)
        socket.on('timeout', () => this.#lose(`socket timeout waiting on ${this.#command}`))
        socket.on('error', (err) => this.#lose(`${err}`, err))
        socket.on('close', () => this.#lose('closed connection'))
        socket.on('end', () => {
            socket.writable = false
            if (this.#quitting) this.close()
        })
        socket.on('line', (line) => this.#read_line(line))
    }

    #lose(reason, cause) {
        if (this.#quitting) return this.close()
        if (this.#failure) return
        this.#failure = new SessionError(reason, { cause })
        this.#fail(this.#failure)
    }

    #read_line(line) {
        this.log.logprotocol(`S: ${line}`)
        // the server may answer QUIT without closing its side
        if (this.#quitting) return this.close()
        if (this.#failure) return

        let read
        try {
            read = this.#reader.read(line)
        } catch (err) {
            if (err instanceof OversizedReply) return this.#lose('oversized reply')
            return this.#lose(`unrecognized response: ${utils.sanitize(line)}`)
        }
        if (!read) return
        if (!/^[2-5]/.test(read.code)) return this.#lose(`unrecognized response: ${utils.sanitize(line)}`)

        const reply = new Reply(read.code, ...split_enhanced_code(read.lines))
        if (!this.#deliver_reply) return this.#replies.push(reply)
        this.#deliver_reply(reply)
        this.#deliver_reply = null
    }

    // A reply that is already here answers no command. Taking it for the answer to the next one
    // would put every later reply on the wrong command. After STARTTLS, it may have been
    // injected ahead of the TLS session (RFC 3207 §4.2).
    #expect_silence() {
        if (this.#failure) throw this.#failure
        if (!this.#replies.length && !this.#reader.partial_code) return
        this.#lose('sent a reply to no command')
        throw this.#failure
    }

    // RFC 5321 §3.8: a server may answer any command with 421 and close, without waiting for one
    #is_hanging_up() {
        return (this.#replies[0]?.code ?? this.#reader.partial_code) === '421'
    }

    /** @returns {Promise<Reply>} rejects with a SessionError when the connection is lost first */
    async reply() {
        if (this.#replies.length) return this.#replies.shift()
        if (this.#failure) throw this.#failure
        const arrived = new Promise((resolve) => (this.#deliver_reply = resolve))
        return Promise.race([arrived, this.lost])
    }

    /**
     * @param {string} line
     * @param {{ command?: string, secret?: boolean }} [opts]
     *   command: what the line is, when it doesn't start with a verb
     *   secret: keeps the line out of the protocol log
     */
    async send(line, { command = line.split(' ')[0].toLowerCase(), secret = false } = {}) {
        if (command !== 'starttls' && this.#is_hanging_up()) return this.reply()
        this.#expect_silence()
        if (!this.socket.writable) throw new SessionError('socket not writable')
        this.#write(line, command, secret)
        return this.reply()
    }

    #write(line, command, secret = false) {
        this.#command = command
        this.log.logprotocol(`C: ${secret ? '[redacted]' : line.replace(/^(AUTH\s+\S+\s+).+$/i, '$1[redacted]')}`)
        this.socket.write(`${line}\r\n`, 'utf8', (err) => {
            if (err) this.log.logcrit(`Socket write failed unexpectedly: ${err}`)
        })
        this.socket.setTimeout((reply_timeouts[command] ?? default_reply_timeout) * 1000)
    }

    /**
     * Sends the message, without the final dot.
     * @param {() => import('node:stream').Readable} open_body
     * @returns {Promise<Reply | undefined>} a reply, when the server didn't wait for the end
     */
    async send_body(open_body) {
        this.#body_cut_short = true
        // unlike after other commands, the server can already be answering what comes next
        if (this.#replies.length || this.#reader.partial_code) return this.reply()
        this.#expect_silence()
        // an open that fails emits 'error', which without a listener ends the process
        const body = (this.#body = open_body())
        this.socket.setTimeout(data_block_timeout * 1000)
        const sent = new Promise((resolve, reject) => {
            body.on('data', (data) => this.log.logdata(`C: ${data}`))
            body.on('end', resolve)
            body.on('error', (err) => reject(new SessionError(`reading the message failed: ${err}`)))
        })
        body.pipe(this.socket, { end: false })
        const reply = this.reply()
        const early_reply = await Promise.race([sent, reply])
        if (early_reply || this.#reader.partial_code) return reply
        this.#deliver_reply = null
        this.#body_cut_short = false
    }

    // Neither closing the socket nor QUIT ends the pipe, which would hold the queue file open
    #stop_body() {
        this.#body?.unpipe?.(this.socket)
        this.#body?.destroy?.()
    }

    /** @returns {Promise<void>} once the session is secured */
    async upgrade(tls_options) {
        this.#expect_silence()
        const secured = new Promise((resolve) => {
            this.socket.upgrade(tls_options, (verified, error, cert, cipher) => {
                this.log.loginfo('secured', {
                    verified,
                    ...(cipher && { cipher: cipher.name, version: cipher.version }),
                    ...(error && { error }),
                    ...(cert?.subject && { cn: cert.subject.CN, organization: cert.subject.O }),
                    ...(cert?.issuer && { issuer: cert.issuer.O }),
                    ...(cert?.valid_to && { expires: cert.valid_to }),
                    ...(cert?.fingerprint && { fingerprint: cert.fingerprint }),
                })
                resolve()
            })
        })
        await Promise.race([secured, this.lost])
    }

    /** Ends the session, and closes the connection once the server has answered. */
    quit() {
        this.#stop_body()
        // mid-message, QUIT would be a line of it
        if (this.#failure || this.#body_cut_short || !this.socket.writable) return this.close()
        this.#quitting = true
        this.#write('QUIT', 'quit')
    }

    close() {
        if (this.#closed) return
        this.#closed = true
        this.#stop_body()
        client_pool.release_client(this.socket)
    }
}
