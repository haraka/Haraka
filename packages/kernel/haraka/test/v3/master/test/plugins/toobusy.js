import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { after, beforeEach, describe, it } from 'node:test'

import { assertCont, assertDeny, callHook, makePlugin, stub } from '@haraka/test-fixtures'

// the real toobusy-js measures event-loop lag, which a loaded CI box can push past maxLag
const require = createRequire(import.meta.url)
const toobusyPath = require.resolve('toobusy-js')
const realToobusy = require.cache[toobusyPath]

const makeFakeToobusy = () => {
    const fake = () => fake.busy
    fake.busy = false
    fake.max = 70
    fake.lag = () => 120
    fake.maxLag = (ms) => {
        if (ms !== undefined) fake.max = ms
        return fake.max
    }
    return fake
}

const installToobusy = (exports) => {
    require.cache[toobusyPath] = { id: toobusyPath, filename: toobusyPath, loaded: true, exports }
}

const uninstallableToobusy = () => {
    const entry = { id: toobusyPath, filename: toobusyPath, loaded: true }
    Object.defineProperty(entry, 'exports', {
        get() {
            throw new Error("Cannot find module 'toobusy-js'")
        },
    })
    require.cache[toobusyPath] = entry
}

describe('toobusy', () => {
    let plugin
    let toobusy

    beforeEach(() => {
        toobusy = makeFakeToobusy()
        installToobusy(toobusy)
        plugin = makePlugin('toobusy', { register: false })
        plugin.config.get = () => ''
        plugin.logcrit = stub()
        plugin.logerror = stub()
    })

    after(() => {
        if (realToobusy) require.cache[toobusyPath] = realToobusy
        else delete require.cache[toobusyPath]
    })

    describe('register', () => {
        it('registers check_busy first on connect', () => {
            plugin.register_hook = stub()
            plugin.register()
            assert.deepEqual(plugin.register_hook.calls, [['connect', 'check_busy', -100]])
        })

        it('registers nothing when toobusy-js is not installed', () => {
            uninstallableToobusy()
            plugin.register_hook = stub()

            plugin.register()

            assert.equal(plugin.register_hook.called, false)
            assert.match(String(plugin.logerror.args[0]), /npm install -g toobusy-js/)
        })
    })

    describe('loadConfig', () => {
        for (const { value, expected } of [
            { value: '100', expected: 100 },
            { value: '0', expected: 70 },
            { value: '', expected: 70 },
            { value: 'notanumber', expected: 70 },
        ]) {
            it(`maxlag '${value}' sets maxLag to ${expected}`, () => {
                plugin.config.get = () => value
                plugin.register()
                assert.equal(toobusy.max, expected)
            })
        }

        it('applies a changed maxlag on reload', () => {
            let maxlag = '100'
            let reload
            plugin.config.get = (file, type, cb) => {
                reload = cb
                return maxlag
            }
            plugin.register()

            maxlag = '250'
            reload()

            assert.equal(toobusy.max, 250)
        })
    })

    describe('check_busy', () => {
        beforeEach(async () => {
            plugin.register()
            // was_busy is module state: clear what an earlier test left behind
            await callHook(plugin, 'check_busy')
        })

        it('accepts connections while not busy', async () => {
            assertCont(await callHook(plugin, 'check_busy'))
            assert.equal(plugin.logcrit.called, false)
        })

        it('defers connections while busy', async () => {
            toobusy.busy = true
            assertDeny(await callHook(plugin, 'check_busy'), /Too busy/, DENYSOFTDISCONNECT)
            assert.match(plugin.logcrit.args[0], /lag=120 max=70/)
        })

        it('logs once per busy episode', async () => {
            for (const busy of [true, true, false, true, true]) {
                toobusy.busy = busy
                await callHook(plugin, 'check_busy')
            }
            assert.equal(plugin.logcrit.callCount, 2)
        })
    })
})
