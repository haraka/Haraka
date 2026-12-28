// One SMTP or LMTP conversation. It reports what became of each recipient, and leaves
// the queue, the retries and the bounces to its caller.

import * as utils from '@haraka/utils'

import smtp_client from '../smtp_client.js'
import tls_socket from '../tls_socket.js'
import obtls from './tls.js'
import { Reply, SessionError } from './wire.js'

export { SessionError }

/** The server's answer to the whole message, rather than to one recipient. */
class Refused extends Error {
    constructor(reply) {
        super(`${reply}`)
        this.reply = reply
    }
}

const NO_EXTENSIONS = { starttls: false, smtputf8: false, auth: [] }

function parse_extensions({ lines }) {
    const keywords = lines.map((line) => line.trim().toUpperCase())
    const auth = keywords.findLast((line) => /^AUTH\s+\S/.test(line))
    return {
        starttls: keywords.includes('STARTTLS'),
        smtputf8: keywords.includes('SMTPUTF8'),
        auth: auth ? auth.split(/\s+/).slice(1) : [],
    }
}

const has_non_ascii = (string) => /\P{ASCII}/u.test(string)

/**
 * @typedef {object} Verdict
 * @property {'delivered' | 'deferred' | 'bounced'} fate
 * @property {Reply} reply without a code when the connection was lost before the server's reply
 */

/**
 * @typedef {object} Result
 * @property {Map<object, Verdict>} verdicts one for each recipient, in the order they were reached
 * @property {Reply} [refusal] the reply that refused the whole message
 * @property {boolean} secured
 * @property {boolean} authenticated
 */

export class Conversation {
    secured = false
    authenticated = false
    #verdicts = new Map()
    #extensions = NO_EXTENSIONS
    #tls_nogo_since = null

    /**
     * @param {object} opts
     * @param {import('./wire.js').Wire} opts.wire
     * @param {object} opts.mx
     * @param {string} opts.host
     * @param {string} opts.tls_mode see tls_socket.tls_modes
     * @param {object} opts.todo
     * @param {() => import('node:stream').Readable} opts.open_body
     * @param {object} opts.log
     */
    constructor({ wire, mx, host, tls_mode, todo, open_body, log }) {
        Object.assign(this, { wire, mx, host, tls_mode, todo, open_body, log })
        this.requires_tls = tls_socket.is_tls_mandatory(tls_mode)
    }

    /**
     * @returns {Promise<Result>} rejects when nothing is decided for any recipient, so that it is
     *   safe to try the next server
     */
    async run() {
        let refusal
        try {
            await this.#open_session()
            await this.#send_message()
        } catch (err) {
            if (!(err instanceof Refused)) throw err
            refusal = err.reply
            this.#refuse_message(refusal)
        }
        const { secured, authenticated } = this
        return { verdicts: this.#verdicts, refusal, secured, authenticated }
    }

    async #open_session() {
        this.#expect_accepted('connect', await this.wire.reply())
        await this.#hello()
        // before AUTH, which must not go out in the clear
        if (await this.#wants_tls()) await this.#start_tls()
        await this.#authenticate()
    }

    #expect_accepted(command, reply) {
        if (!smtp_client.is_accepted(command, reply.code)) throw new Refused(reply)
    }

    async #command(verb, args) {
        this.#guard_tls_mode(verb)
        return this.wire.send(args ? `${verb} ${args}` : verb)
    }

    // For safety against programming mistakes
    #guard_tls_mode(verb) {
        if (!this.requires_tls || ['EHLO', 'LHLO', 'STARTTLS'].includes(verb)) return
        const { socket } = this.wire
        if (this.tls_mode === 'verified' ? socket.isSecure() : socket.isEncrypted()) return
        throw new SessionError(`${verb} blocked, tls=${this.tls_mode} session not secured`)
    }

    async #hello() {
        const verb = this.mx.using_lmtp ? 'LHLO' : 'EHLO'
        const reply = await this.#command(verb, this.mx.bind_helo)
        if (verb === 'EHLO' && reply.is_permanent) {
            // HELO has no STARTTLS, so it can't satisfy a mandatory TLS mode
            if (this.requires_tls && !this.secured) {
                throw new SessionError(`EHLO rejected, tls=${this.tls_mode} needs STARTTLS`)
            }
            this.#extensions = NO_EXTENSIONS
            return this.#expect_accepted('helo', await this.#command('HELO', this.mx.bind_helo))
        }
        this.#expect_accepted('ehlo', reply)
        this.#extensions = parse_extensions(reply)
    }

    async #wants_tls() {
        const { host, log, tls_mode } = this
        if (this.requires_tls) {
            if (!this.#extensions.starttls) throw new SessionError(`STARTTLS not offered, tls=${tls_mode}`)
            return true
        }
        if (tls_mode === 'none' || this.mx.without_tls || !this.#extensions.starttls) return false
        if (obtls.cfg === undefined) {
            log.logerror(`Oops, TLS config not loaded yet!`)
            return false
        }

        const lookup = obtls.check_tls_nogo(host).catch((err) => {
            throw new SessionError(`session setup failed: ${err.message}`)
        })
        this.#tls_nogo_since = await Promise.race([lookup, this.wire.lost])
        if (!this.#tls_nogo_since) return true
        log.loginfo(`TLS disabled for ${host} because it was marked as non-TLS on ${this.#tls_nogo_since}`)
        return false
    }

    async #start_tls() {
        const { mx, tls_mode } = this
        const reply = await this.#command('STARTTLS')
        if (!smtp_client.is_accepted('starttls', reply.code)) {
            // RFC 3207's refusal is 454; some servers send 5xx. A 421 closes the session (RFC 5321 §3.8)
            if (reply.code === '421') throw new Refused(reply)
            if (!/^[45]/.test(reply.code)) throw new SessionError(`unexpected reply to STARTTLS (${reply.code})`)
            if (this.requires_tls) throw new SessionError(`STARTTLS refused (${reply.code}), tls=${tls_mode}`)
            return
        }

        const tls_options = obtls.get_tls_options(mx)
        if (tls_mode === 'verified') tls_options.rejectUnauthorized = true
        await this.wire.upgrade(tls_options)
        this.secured = true
        await this.#hello()
    }

    async #authenticate() {
        const { host, log, mx } = this
        if (!mx.auth_user || !mx.auth_pass) return

        if (!this.secured && this.tls_mode !== 'none') {
            const nogo = `${host} is marked non-TLS since ${this.#tls_nogo_since}`
            throw new SessionError(
                this.#tls_nogo_since
                    ? `AUTH requires TLS, but ${nogo}. To allow plaintext AUTH, add it to no_tls_hosts`
                    : 'AUTH requires TLS',
            )
        }

        const offered = this.#extensions.auth
        const mechanism = mx.auth_type
            ? mx.auth_type.toUpperCase()
            : ['CRAM-MD5', 'PLAIN', 'LOGIN'].find((m) => offered.includes(m))
        const exchange = offered.includes(mechanism) && this.#auth_exchange(mechanism)
        if (!exchange) {
            log.logwarn(
                `Sending without AUTH for ${this.todo.domain}: ${host} offers ${offered.join(',') || 'none'}, wanted ${mechanism ?? 'any'}`,
            )
            return
        }

        let reply = await this.#command('AUTH', exchange.initial)
        while (reply.code[0] === '3') {
            const answer = exchange.answer(reply.text)
            if (answer === undefined) break
            reply = await this.wire.send(answer, { command: 'auth', secret: true })
        }
        this.#expect_accepted('auth', reply)
        this.authenticated = true
    }

    /** @returns {{ initial: string, answer: (challenge: string) => string | undefined } | undefined} */
    #auth_exchange(mechanism) {
        // the ini reader makes a number of an all-digit value
        const [user, pass] = [String(this.mx.auth_user), String(this.mx.auth_pass)]
        switch (mechanism) {
            case 'PLAIN':
                return { initial: `PLAIN ${utils.base64(`\0${user}\0${pass}`)}`, answer: () => undefined }
            case 'LOGIN': {
                const answers = { VXNlcm5hbWU6: user, UGFzc3dvcmQ6: pass } // Username: and Password:
                return {
                    initial: 'LOGIN',
                    answer(challenge) {
                        const value = Object.hasOwn(answers, challenge) ? utils.base64(answers[challenge]) : undefined
                        delete answers[challenge] // a server that repeats a prompt could go on forever
                        return value
                    },
                }
            }
            case 'CRAM-MD5': {
                let answered = false
                return {
                    initial: 'CRAM-MD5',
                    answer(challenge) {
                        if (answered) return
                        answered = true
                        return utils.cram_md5_response(user, pass, challenge)
                    },
                }
            }
        }
    }

    async #send_message() {
        const { wire, mx } = this
        const recipients = this.todo.rcpt_to
        const { smtputf8 } = this.#extensions

        const sender = this.todo.mail_from.format(!smtputf8)
        // RFC 6531 §3.4: a non-ASCII RCPT TO needs the parameter too
        const needs_smtputf8 =
            smtputf8 && (has_non_ascii(sender) || recipients.some((rcpt) => has_non_ascii(rcpt.format(false))))
        this.#expect_accepted('mail', await this.#command('MAIL', `FROM:${sender}${needs_smtputf8 ? ' SMTPUTF8' : ''}`))

        const accepted = []
        for (const rcpt of recipients) {
            const reply = await this.#command('RCPT', `TO:${rcpt.format(!smtputf8)}`)
            // RFC 5321 §4.2.1: any 2yz accepts the recipient, e.g. 251 (will forward)
            if (smtp_client.is_accepted('rcpt', reply.code)) accepted.push(rcpt)
            // RFC 5321 §4.5.3.1.10: some servers refuse recipients past their
            // per-message limit with 552 instead of 452, so retry them later
            else this.#refuse_rcpt(rcpt, reply, reply.is_permanent && reply.code !== '552')
        }
        if (!accepted.length) return

        this.#expect_accepted('data', await this.#command('DATA'))
        const early_reply = await wire.send_body(this.open_body)
        if (early_reply) throw new Refused(early_reply)

        const reply = await wire.send('.', { command: 'dot' })
        if (mx.using_lmtp) return this.#read_lmtp_verdicts(accepted, reply)
        this.#expect_accepted('dot', reply)
        for (const rcpt of accepted) this.#verdicts.set(rcpt, { fate: 'delivered', reply })
    }

    #refuse_rcpt(rcpt, reply, permanent = reply.is_permanent) {
        if (!/^[45]/.test(reply.code)) throw new Refused(reply)
        this.log.lognotice(`recipient ${rcpt} ${permanent ? 'rejected' : 'deferred'}: ${reply}`)
        this.#verdicts.set(rcpt, { fate: permanent ? 'bounced' : 'deferred', reply })
    }

    // RFC 2033 §4.2: one reply per accepted recipient, in RCPT order
    async #read_lmtp_verdicts(accepted, first_reply) {
        for (const [i, rcpt] of accepted.entries()) {
            try {
                const reply = i === 0 ? first_reply : await this.wire.reply()
                if (smtp_client.is_accepted('dot', reply.code)) this.#verdicts.set(rcpt, { fate: 'delivered', reply })
                else this.#refuse_rcpt(rcpt, reply)
            } catch (err) {
                if (i === 0) throw err
                // The next server would deliver to the recipients before this one again
                const reply = new Reply(undefined, undefined, [err.message])
                for (const unsettled of accepted.slice(i)) this.#verdicts.set(unsettled, { fate: 'deferred', reply })
                return
            }
        }
    }

    #refuse_message(reply) {
        const fate = reply.is_permanent ? 'bounced' : 'deferred'
        for (const rcpt of this.todo.rcpt_to) {
            const earlier = this.#verdicts.get(rcpt)?.fate
            // The server's own answer to a recipient stands, unless this one is worse
            if (earlier === 'bounced' || earlier === fate) continue
            this.#verdicts.set(rcpt, { fate, reply })
        }
    }
}
