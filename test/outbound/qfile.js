import { describe, it } from 'node:test'
import assert from 'node:assert'
import os from 'node:os'

import qfile from '../../outbound/qfile.js'

describe('outbound/qfile', () => {
    describe('name', () => {
        it('name() basic functions', () => {
            const name = qfile.name()
            const split = name.split('_')
            assert.equal(split.length, 7)
            assert.equal(split[2], 0)
            assert.equal(split[3], process.pid)
        })

        it('name() with overrides', () => {
            const overrides = {
                arrival: 12345,
                next_attempt: 12345,
                attempts: 15,
                pid: process.pid,
                uid: 'XXYYZZ',
                host: os.hostname(),
            }
            const name = qfile.name(overrides)
            const split = name.split('_')
            assert.equal(split.length, 7)
            assert.equal(split[0], overrides.arrival)
            assert.equal(split[1], overrides.next_attempt)
            assert.equal(split[2], overrides.attempts)
            assert.equal(split[3], overrides.pid)
            assert.equal(split[4], overrides.uid)
            assert.equal(split[6], overrides.host)
        })

        it('rnd_unique() is unique-ish', () => {
            const repeats = 1000
            const u = qfile.rnd_unique()
            for (let i = 0; i < repeats; i++) {
                assert.notEqual(u, qfile.rnd_unique())
            }
        })
    })

    describe('parts', () => {
        it('parts() updates previous queue filenames', () => {
            // $nextattempt_$attempts_$pid_$uniq.$host
            const name = '1111_0_2222_3333.foo.example.com'
            const parts = qfile.parts(name)
            assert.equal(parts.next_attempt, 1111)
            assert.equal(parts.attempts, 0)
            assert.equal(parts.pid, 2222)
            assert.equal(parts.host, 'foo.example.com')
        })

        it('parts() handles standard queue filenames', () => {
            const overrides = {
                arrival: 12345,
                next_attempt: 12345,
                attempts: 15,
                pid: process.pid,
                uid: 'XXYYZZ',
                host: os.hostname(),
            }
            const name = qfile.name(overrides)
            const parts = qfile.parts(name)
            assert.equal(parts.arrival, overrides.arrival)
            assert.equal(parts.next_attempt, overrides.next_attempt)
            assert.equal(parts.attempts, overrides.attempts)
            assert.equal(parts.pid, overrides.pid)
            assert.equal(parts.uid, overrides.uid)
            assert.equal(parts.host, overrides.host)
        })

        it('handles 4-part legacy filename', () => {
            const r = qfile.parts('1484878079415_0_12345_8888.mta1.example.com')
            delete r.arrival
            delete r.uid
            delete r.counter
            assert.deepEqual(r, {
                next_attempt: 1484878079415,
                attempts: 0,
                pid: 12345,
                host: 'mta1.example.com',
                age: 0,
            })
        })

        it('handles 7-part standard filename', () => {
            const r = qfile.parts('1516650518128_1516667073032_8_29538_TkPZWz_1_haraka')
            delete r.age
            assert.deepEqual(r, {
                arrival: 1516650518128,
                next_attempt: 1516667073032,
                attempts: 8,
                pid: 29538,
                uid: 'TkPZWz',
                counter: 1,
                host: 'haraka',
            })
        })

        it('punts on 5-part filename', () => {
            assert.deepEqual(qfile.parts('1516650518128_1516667073032_8_29538_TkPZWz'), null)
        })

        it('parts() returns the raw host, so name(parts) does not re-escape it', () => {
            const overrides = {
                arrival: 12345,
                next_attempt: 12345,
                attempts: 15,
                pid: process.pid,
                uid: 'XXYYZZ',
                host: 'mt_a1.example.com',
            }
            const name = qfile.name(overrides)
            const parts = qfile.parts(name)
            assert.equal(parts.host, overrides.host)

            // a temp-fail rename feeds parts back into name()
            const renamed = qfile.name({ ...parts, next_attempt: 23456 })
            assert.equal(renamed.split('_')[6], name.split('_')[6])
            assert.equal(qfile.parts(renamed).host, overrides.host)
        })
    })

    describe('hostname', () => {
        it('defaults to os.hostname()', () => {
            assert.deepEqual(qfile.hostname(), os.hostname())
        })

        it('replaces backslash char', () => {
            assert.deepEqual(qfile.hostname('mt\\a1.exam\\ple.com'), 'mt\\057a1.exam\\057ple.com')
        })

        it('replaces underscore char', () => {
            assert.deepEqual(qfile.hostname('mt_a1.exam_ple.com'), 'mt\\137a1.exam\\137ple.com')
        })
    })
})
