// Reads the replies of an SMTP or LMTP server, for everything in Haraka that is a client of one.

// RFC 5321 §4.2: the text after the code is optional
const reply_regexp = /^(\d{3})(?:([ -])(.*)|\r?\n?$)/

// RFC 5321 §4.5.3.1.5 caps a reply line at 512 octets; real multi-line replies
// (EHLO, verbose 5xx) run to a few dozen lines. A peer that streams
// continuation lines must not grow the worker's heap without limit.
const MAX_REPLY_LINES = 100
const MAX_REPLY_BYTES = 64 * 1024

// RFC 5321 §4.2.1: DATA is accepted with a 3yz, and other commands with a 2yz
export const is_accepted = (command, code) => {
    // RFC 3207 §4: any other 2yz is a stray reply, and the 220 would land in the TLS handshake
    if (command === 'starttls') return code === '220'
    return code[0] === (command === 'data' ? '3' : '2')
}

export class UnrecognizedReply extends Error {}
export class OversizedReply extends Error {}

/**
 * @typedef {object} Reply
 * @property {string} code
 * @property {string[]} lines the text of each line, after the code
 * @property {boolean} unasked it came too soon to answer the last command
 */

export class ReplyReader {
    #lines = []
    #bytes = 0
    #code
    #unasked = false
    #just_sent = false
    #failed = false

    /** The code of a reply that has begun and not ended. */
    get partial_code() {
        return this.#lines.length ? this.#code : undefined
    }

    /**
     * To be called for each command that is sent. The lines of one packet are read without a
     * pause, so a reply that begins before the next microtask was sent before the command was.
     */
    sent() {
        this.#drop_lines()
        this.#just_sent = true
        queueMicrotask(() => (this.#just_sent = false))
    }

    /**
     * Once it has thrown, the rest of what the server says is ignored.
     *
     * @param {string} line
     * @returns {Reply | undefined} the reply that this line completes
     */
    read(line) {
        if (this.#failed) return
        const matches = reply_regexp.exec(line)
        if (!matches) {
            this.#failed = true
            throw new UnrecognizedReply(line)
        }

        const [, code, separator = ' ', text = ''] = matches
        // nothing may ever end a stray reply, and the answer to the command must not be lost in it
        if (this.#unasked && !this.#just_sent) this.#drop_lines()
        // RFC 5321 §4.2: every line of a multi-line reply carries its code
        if (this.#lines.length && code !== this.#code) {
            this.#failed = true
            throw new UnrecognizedReply(line)
        }
        if (!this.#lines.length) this.#unasked = this.#just_sent
        this.#code = code
        this.#lines.push(text)
        this.#bytes += Buffer.byteLength(text)
        const is_oversized = this.#lines.length > MAX_REPLY_LINES || this.#bytes > MAX_REPLY_BYTES
        if (separator === '-' && !is_oversized) return

        const reply = { code, lines: this.#lines, unasked: this.#unasked }
        this.#drop_lines()
        if (is_oversized) {
            this.#failed = true
            throw new OversizedReply()
        }
        return reply
    }

    #drop_lines() {
        this.#lines = []
        this.#bytes = 0
    }
}
