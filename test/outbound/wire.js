import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createReadStream } from 'node:fs'
import { PassThrough } from 'node:stream'

import '../fixtures/outbound.js'
import { SessionError, Wire } from '../../outbound/wire.js'

const tick = () => new Promise(setImmediate)
const log = { loginfo() {}, logprotocol() {}, logdata() {}, logcrit() {} }

describe('outbound/wire', () => {
    let socket, wire, sent

    beforeEach(() => {
        sent = []
        socket = Object.assign(new EventEmitter(), {
            name: 'mock',
            writable: true,
            write: (line) => sent.push(line),
            setTimeout() {},
            destroy() {},
        })
        wire = new Wire(socket, log)
    })

    // all in one packet
    const say = (...lines) => lines.forEach((line) => socket.emit('line', `${line}\r\n`))

    it('takes a 421 for the answer to the next command (RFC 5321 §3.8)', async () => {
        say('250 ok', '421-4.7.0 too many errors')
        await wire.reply()
        const reply = wire.send('DATA')
        say('421 4.7.0 bye')
        assert.equal(`${await reply}`, '421 4.7.0 too many errors bye')
        assert.deepEqual(sent, [])
    })

    for (const [line, extc, text] of [
        ['550 5.1.1 no such user', '5.1.1', 'no such user'],
        ['550 #5.1.1 no such user', '5.1.1', 'no such user'],
        ['550 5.1.1', '5.1.1', ''],
        ['550 no such user', undefined, 'no such user'],
        ['550', undefined, ''],
    ]) {
        it(`reads the enhanced code of "${line}"`, async () => {
            say(line)
            const reply = await wire.reply()
            assert.deepEqual([reply.code, reply.extc, reply.text], ['550', extc, text])
        })
    }

    for (const line of ['150 odd', '650 odd', 'hello']) {
        it(`"${line}" is no reply`, async () => {
            say(line)
            await assert.rejects(wire.reply(), SessionError)
        })
    }

    it('takes no 421 for the answer to STARTTLS', async () => {
        say('250 ok', '421 bye')
        await wire.reply()
        await assert.rejects(wire.send('STARTTLS'), SessionError)
    })

    it('waits for the rest of a reply that began before the end of the message', async () => {
        const body = new PassThrough()
        const result = wire.send_body(() => body)
        body.resume()
        say('552-5.3.4 too big')
        body.end()
        await tick()
        await tick()
        say('552 5.3.4 see policy')
        assert.equal(`${await result}`, '552 5.3.4 too big see policy')
        wire.quit()
        assert.ok(!sent.includes('QUIT\r\n'), 'QUIT would be a line of the message')
    })

    for (const stray of ['250 what?', '421 bye']) {
        it(`opens no message after a stray ${stray}`, async () => {
            let opened = false
            say('354 go', stray)
            await wire.reply()
            await wire
                .send_body(() => {
                    opened = true
                    return createReadStream('/nonexistent')
                })
                .catch((err) => assert.ok(err instanceof SessionError))
            wire.quit()
            await tick()
            assert.equal(opened, false)
        })
    }

    it('rejects when the message cannot be opened', async () => {
        const result = wire.send_body(() => createReadStream('/nonexistent'))
        await assert.rejects(result, /reading the message failed: .*ENOENT/)
    })
})
