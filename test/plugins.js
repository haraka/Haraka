process.env.WITHOUT_CONFIG_CACHE = true

import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

import * as constants from '@haraka/constants'

// imports are hoisted: load these after WITHOUT_CONFIG_CACHE is set
const { default: logger } = await import('../logger.js')
const { default: plugin } = await import('../plugins.js')

const t = {}

const piName = 'testPlugin'

/*

From: https://github.com/haraka/Haraka/pull/1278#issuecomment-172134064

    * Need to test installed mode + core mode
    * Need to test each variation of loading plugins
        INSTALLED MODE
            * Create test/installation/ with config/, plugins/, and node_modules
            * Plugin in <install_dir>/plugins/<name>.js
            * Plugin in <install_dir>/plugins/<name>/ with package.json
            * Plugin in <install_dir>/node_modules/<name>/ with package.json
        CORE MODE + INSTALLED MODE
            * Plugin in <core>/plugins/<name>.js
            * Plugin in <core>/plugins/<name>/ with package.json
            * Plugin in <core>/node_modules/<name>/ with package.json
    * Need to test conflict on name in various forms
        * Check plugins/<name>.js loads, not node_modules/<name>/package.json
        * Should be enough of a check(?)
    * Need to test plugin not existing
        * Check <bogus_name_guaranteed_to_not_exist> fails
    * Need to test plugin existing and failing to compile
        * Create bad plugin in test/installation/plugins/bad_plugin.js
    * Need to test plugin inheritance
        * Base plugin in test/installation/plugins/base_plugin.js
        * Real plugin in test/installation/plugins/inherits.js
        * Check base methods work
        * Check plugin.base.base_plugin is set/correct
    * Plugin timeouts (already tested)

*/

describe('plugin', () => {
    it('new Plugin() object', () => {
        const pi = new plugin.Plugin(piName)
        assert.ok(pi)
    })

    describe('get_timeout', () => {
        const toPath = path.resolve('config', `${piName}.timeout`)
        it('0s', (tc, done) => {
            fs.writeFile(toPath, '0', () => {
                t.plugin = new plugin.Plugin(piName)
                assert.equal(t.plugin.timeout, 0)
                fs.unlink(toPath, done)
            })
        })

        it('3s', (tc, done) => {
            fs.writeFile(toPath, '3', () => {
                t.plugin = new plugin.Plugin(piName)
                assert.equal(t.plugin.timeout, 3)
                fs.unlink(toPath, done)
            })
        })

        it('60s', (tc, done) => {
            fs.writeFile(toPath, '60', () => {
                t.plugin = new plugin.Plugin(piName)
                assert.equal(t.plugin.timeout, 60)
                fs.unlink(toPath, done)
            })
        })

        it('30s default (overrides NaN)', (tc, done) => {
            fs.writeFile(toPath, 'apple', () => {
                t.plugin = new plugin.Plugin(piName)
                assert.equal(t.plugin.timeout, 30)
                fs.unlink(toPath, done)
            })
        })
    })

    describe('plugin_paths', () => {
        beforeEach(() => {
            delete process.env.HARAKA
        })

        afterEach(() => {
            delete process.env.HARAKA
        })

        it('CORE plugin: (tls)', () => {
            const p = new plugin.Plugin('tls')

            assert.equal(p.plugin_path, path.resolve(import.meta.dirname, '..', 'plugins', 'tls.js'))
        })

        it('INSTALLED override: (tls)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('tls')

            assert.equal(p.plugin_path, path.resolve(import.meta.dirname, 'installation', 'plugins', 'tls.js'))
        })

        it('INSTALLED node_modules package plugin: (test-plugin)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('test-plugin')

            assert.equal(
                p.plugin_path,
                path.resolve(import.meta.dirname, 'installation', 'node_modules', 'test-plugin', 'package.json'),
            )
            assert.ok(p.hasPackageJson)
            try {
                p._compile()
                assert.ok(true, 'compiles OK')
            } catch (e) {
                console.error(e.stack)
                assert.ok(false, 'compiles OK')
            }
        })

        it('CORE package plugin: redis', () => {
            const p = new plugin.Plugin('haraka-plugin-redis')

            assert.equal(
                p.plugin_path,
                path.resolve(import.meta.dirname, '..', 'node_modules', 'haraka-plugin-redis', 'package.json'),
            )
            assert.ok(p.hasPackageJson)
        })

        it('plugins overrides node_modules', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('load_first')

            assert.equal(p.plugin_path, path.resolve(import.meta.dirname, 'installation', 'plugins', 'load_first.js'))
            try {
                p._compile()
                assert.ok(true, 'compiles OK')
            } catch (e) {
                console.error(e.stack)
                assert.ok(false, 'compiles OK')
            }
            assert.ok(p.loaded_first)
        })

        it('INSTALLED plugins folder plugin: (folder_plugin)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('folder_plugin')

            assert.equal(
                p.plugin_path,
                path.resolve(import.meta.dirname, 'installation', 'plugins', 'folder_plugin', 'package.json'),
            )
            assert.ok(p.hasPackageJson)
            try {
                p._compile()
                assert.ok(true, 'compiles OK')
            } catch (e) {
                console.error(e.stack)
                assert.ok(false, 'compiles OK')
            }
        })

        it('Inheritance: (inherits)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('inherits')

            assert.equal(p.plugin_path, path.resolve(import.meta.dirname, 'installation', 'plugins', 'inherits.js'))
            try {
                p._compile()
                assert.ok(true, 'compiles OK')
            } catch (e) {
                console.error(e.stack)
                assert.ok(false, 'compiles OK')
            }
            p.register()
            assert.ok(p.base.base_plugin)
        })

        it('CORE plugin file is an ES module: (tarpit)', () => {
            const p = new plugin.Plugin('tarpit')
            p._compile()
            assert.equal(p.isModule, true)
            assert.equal(typeof p.tarpit, 'function')
        })

        it('INSTALLED plugin file is an ES module: (esm_plugin)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('esm_plugin')
            p._compile()
            assert.equal(p.isModule, true)
            p.register()
            assert.ok(p.registered_as_module)
        })

        it('INSTALLED script plugin loads, deprecated: (load_first)', (tc) => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')
            const notices = []
            tc.mock.method(plugin, 'lognotice', (msg) => notices.push(msg))

            const p = new plugin.Plugin('load_first')
            p._compile()
            assert.equal(p.isModule, undefined)
            assert.ok(p.loaded_first)
            assert.deepEqual(notices, [
                'load_first is a script plugin, which is deprecated: convert it to an ES module',
            ])
        })
    })

    describe('register_hook', () => {
        let saved
        beforeEach(() => {
            saved = plugin.registered_hooks
            plugin.registered_hooks = {}
        })
        afterEach(() => {
            plugin.registered_hooks = saved
        })

        const order = () => plugin.registered_hooks.connect.map((h) => `${h.plugin}.${h.method}`)

        it('keeps each hook list in priority order', () => {
            const a = new plugin.Plugin('a')
            const b = new plugin.Plugin('b')
            a.register_hook('connect', 'late', 50)
            b.register_hook('connect', 'early', -50)
            a.register_hook('connect', 'middle')
            assert.deepEqual(order(), ['b.early', 'a.middle', 'a.late'])
        })

        it('keeps registration order within a priority', () => {
            const a = new plugin.Plugin('a')
            const b = new plugin.Plugin('b')
            a.register_hook('connect', 'first')
            b.register_hook('connect', 'second')
            a.register_hook('connect', 'third', 0)
            assert.deepEqual(order(), ['a.first', 'b.second', 'a.third'])
        })

        it('a hook registered after load_plugins, as by an async register(), runs in priority order', async () => {
            const early = new plugin.Plugin('early')
            const asyncRegister = new plugin.Plugin('async_register')
            asyncRegister.register = async function () {
                await Promise.resolve()
                this.register_hook('connect', 'lookup', -10)
            }
            early.register_hook('connect', 'check')
            await asyncRegister.register()
            assert.deepEqual(order(), ['async_register.lookup', 'early.check'])
        })
    })

    describe('plugin_config', () => {
        beforeEach(() => {
            delete process.env.HARAKA
        })

        afterEach(() => {
            delete process.env.HARAKA
        })

        it('CORE plugin: (tls)', () => {
            const p = new plugin.Plugin('tls')

            assert.equal(p.config.root_path, path.resolve(import.meta.dirname, '..', 'config'))
            assert.equal(p.config.overrides_path, undefined)
        })

        it('INSTALLED override: (tls)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('tls')

            assert.equal(p.config.root_path, path.resolve(import.meta.dirname, '..', 'config'))
            assert.equal(p.config.overrides_path, path.resolve(import.meta.dirname, 'installation', 'config'))
            const tls_ini = p.config.get('tls.ini')
            assert.equal(tls_ini.main.ciphers, 'test')
        })

        it('INSTALLED node_modules package plugin: (test-plugin)', () => {
            process.env.HARAKA = path.resolve(import.meta.dirname, '..', 'test', 'installation')

            const p = new plugin.Plugin('test-plugin')

            assert.equal(
                p.config.root_path,
                path.resolve(import.meta.dirname, 'installation', 'node_modules', 'test-plugin', 'config'),
            )
            assert.equal(p.config.overrides_path, path.resolve(import.meta.dirname, 'installation', 'config'))
        })
    })
})

describe('run_hooks logging', () => {
    let logged
    let saved
    const records = () => logged.filter((l) => l.hook)

    beforeEach(() => {
        logged = []
        saved = {
            loglevel: logger.loglevel,
            hooks: plugin.registered_hooks,
            plugins: plugin.registered_plugins,
        }
        plugin.registered_hooks = { unrecognized_command: [] }
        plugin.registered_plugins = {}
    })

    afterEach(() => {
        logger.loglevel = saved.loglevel
        plugin.registered_hooks = saved.hooks
        plugin.registered_plugins = saved.plugins
    })

    function register(name, handler) {
        const pi = new plugin.Plugin(name)
        pi.hook_unrecognized_command = handler
        plugin.registered_plugins[name] = pi
        plugin.registered_hooks.unrecognized_command.push({ plugin: name, method: 'hook_unrecognized_command' })
    }

    function run_unrecognized(level, authenticating, line) {
        logger.loglevel = logger.levels[level]
        const conn = {
            notes: { authenticating },
            loginfo: (data) => logged.push(data),
            logdebug: (data) => logged.push(data),
            unrecognized_command_respond() {},
        }
        plugin.run_hooks('unrecognized_command', conn, [line])
    }

    function auth_handler(next, connection) {
        connection.notes.authenticating = false
        next(constants.ok)
    }

    it('omits an AUTH exchange line from the log', () => {
        register('auth_test', auth_handler)
        run_unrecognized('INFO', true, 'c2VjcmV0')
        assert.equal(records().length, 1)
        assert.equal(records()[0].params, '')
    })

    it('omits an AUTH exchange line logged at DEBUG by an earlier plugin', () => {
        register('earlier', (next) => next())
        register('auth_test', auth_handler)
        run_unrecognized('DEBUG', true, 'c2VjcmV0')
        assert.equal(records().length, 2)
        assert.ok(!JSON.stringify(logged).includes('c2VjcmV0'))
    })

    it('logs an unrecognized command outside an AUTH exchange', () => {
        register('other', (next) => next(constants.ok))
        run_unrecognized('INFO', false, 'XYZZY')
        assert.equal(records().length, 1)
        assert.equal(records()[0].params, 'XYZZY')
    })
})

describe('teardown hooks', () => {
    const saved = {}

    beforeEach(() => {
        Object.assign(saved, { hooks: plugin.registered_hooks, plugins: plugin.registered_plugins })
        plugin.registered_hooks = {}
        plugin.registered_plugins = {}
    })

    afterEach(() => {
        plugin.registered_hooks = saved.hooks
        plugin.registered_plugins = saved.plugins
    })

    class Connection {
        state = constants.connection.state.DISCONNECTING
        logdebug() {}
        loginfo() {}
        logcrit() {}
    }

    for (const hook of ['reset_transaction', 'disconnect']) {
        for (const [answer, handler, timeout] of [
            ['a DENY', (next) => next(constants.deny), 0],
            ['a timeout', () => {}, 0.01],
        ]) {
            it(`${hook} runs every plugin and finishes after ${answer}`, { timeout: 2000 }, async () => {
                const ran = []
                const add = (name, fn, seconds) => {
                    const pi = new plugin.Plugin(name)
                    pi.timeout = seconds
                    pi.handler = fn
                    plugin.registered_plugins[name] = pi
                    ;(plugin.registered_hooks[hook] ??= []).push({ plugin: name, method: 'handler' })
                }
                add('first', handler, timeout)
                add('second', (next) => next(ran.push('second') && undefined), 0)
                add('last', handler, timeout)

                const conn = new Connection()
                await new Promise((resolve) => {
                    conn[`${hook}_respond`] = resolve
                    plugin.run_hooks(hook, conn)
                })
                assert.deepEqual(ran, ['second'])
            })
        }
    }
})

describe('run_hooks cancellation', () => {
    let saved

    beforeEach(() => {
        saved = {
            hooks: plugin.registered_hooks,
            plugins: plugin.registered_plugins,
        }
        plugin.registered_hooks = {}
        plugin.registered_plugins = {}
    })

    afterEach(() => {
        plugin.registered_hooks = saved.hooks
        plugin.registered_plugins = saved.plugins
    })

    it('keeps a newer hook tracked after a cancelled hook calls back late', () => {
        const callbacks = {}
        const responses = []

        for (const name of ['slow', 'newer']) {
            const pi = new plugin.Plugin(name)
            pi.timeout = 0
            pi.hook_rcpt = (next) => {
                callbacks[name] = next
            }
            plugin.registered_plugins[name] = pi
        }
        plugin.registered_hooks = {
            rcpt: [
                { plugin: 'slow', method: 'hook_rcpt' },
                { plugin: 'newer', method: 'hook_rcpt' },
            ],
        }

        const conn = {
            notes: {},
            hooks_to_run: [],
            transaction: { notes: { skip_plugins: [] } },
            logdebug() {},
            loginfo() {},
            logcrit() {},
            logerror() {},
            lognotice() {},
            rcpt_respond(retval) {
                responses.push(retval)
            },
            disconnect_respond() {},
        }

        plugin.run_hooks('rcpt', conn, ['alice'], (name) => name === 'slow')
        plugin.run_hooks('disconnect', conn, [])
        plugin.run_hooks('rcpt', conn, ['alice'], (name) => name === 'newer')
        const newerHook = conn.current_hook

        callbacks.slow(constants.cont)
        assert.equal(conn.current_hook, newerHook)

        plugin.run_hooks('disconnect', conn, [])
        callbacks.newer(constants.cont)
        assert.deepEqual(responses, [])
    })
})

describe('next.signal and next.deadline', () => {
    let saved, conn, responses

    beforeEach(() => {
        saved = { hooks: plugin.registered_hooks, plugins: plugin.registered_plugins }
        plugin.registered_hooks = {}
        plugin.registered_plugins = {}
        responses = []
        const log = () => {}
        conn = {
            notes: {},
            hooks_to_run: [],
            logdebug: log,
            loginfo: log,
            logcrit: log,
            logerror: log,
            lognotice: log,
            mail_respond: (retval) => responses.push(retval),
            disconnect_respond: log,
        }
    })

    afterEach(() => {
        plugin.registered_hooks = saved.hooks
        plugin.registered_plugins = saved.plugins
    })

    const run = (handler, timeout = 0, hook = 'mail') => {
        const pi = new plugin.Plugin('test')
        pi.timeout = timeout
        pi.handler = handler
        plugin.registered_plugins.test = pi
        plugin.registered_hooks[hook] = [{ plugin: 'test', method: 'handler' }]
        plugin.run_hooks(hook, conn, [])
    }

    it('aborts when the hook times out, and a listener cannot change the answer', (tc) => {
        tc.mock.timers.enable({ apis: ['setTimeout'] })
        let next
        run((n) => {
            next = n
            n.signal.addEventListener('abort', () => n(constants.ok))
        }, 2)
        tc.mock.timers.tick(1999)
        assert.equal(next.signal.aborted, false)
        tc.mock.timers.tick(1)
        assert.equal(next.signal.aborted, true)
        assert.deepEqual(responses, [constants.denysoft])
    })

    it('aborts on a timeout while the client is disconnecting', (tc) => {
        tc.mock.timers.enable({ apis: ['setTimeout'] })
        class Connection {}
        conn = Object.assign(new Connection(), conn)
        let aborted = false
        run((next) => next.signal.addEventListener('abort', () => (aborted = true)), 2)
        conn.state = constants.connection.state.DISCONNECTING
        tc.mock.timers.tick(2000)
        assert.equal(aborted, true)
        assert.deepEqual(responses, [])
    })

    it('aborts when a disconnect cancels the hook', () => {
        let signal
        run((next) => (signal = next.signal))
        plugin.run_hooks('disconnect', conn, [])
        assert.equal(signal.aborted, true)
        assert.deepEqual(responses, [])
    })

    it('does not abort a pending log hook when another line is logged', () => {
        const signals = []
        run((next) => signals.push(next.signal), 0, 'log')
        plugin.run_hooks('log', conn, [])
        assert.deepEqual(
            signals.map((signal) => signal.aborted),
            [false, false],
        )
    })

    it('aborts when the plugin throws without answering', () => {
        let signal
        run((next) => {
            signal = next.signal
            throw new Error('oops')
        })
        assert.equal(signal.aborted, true)
        assert.deepEqual(responses, [constants.cont])
    })

    it('does not abort when the plugin throws after answering', () => {
        let signal
        run((next) => {
            signal = next.signal
            next(constants.ok)
            throw new Error('oops')
        })
        assert.equal(signal.aborted, false)
        assert.deepEqual(responses, [constants.ok])
    })

    it('is already aborted when first read after the hook ended', () => {
        let next
        run((n) => (next = n))
        plugin.run_hooks('disconnect', conn, [])
        assert.equal(next.signal.aborted, true)
    })

    it('does not abort when the plugin answers', () => {
        let signal
        run((next) => {
            signal = next.signal
            next(constants.ok)
        })
        plugin.run_hooks('disconnect', conn, [])
        assert.equal(signal.aborted, false)
        assert.deepEqual(responses, [constants.ok])
    })

    for (const [timeout, deadline] of [
        [30, 31_000],
        [0, undefined],
    ]) {
        it(`deadline is ${deadline} with a timeout of ${timeout}`, (tc) => {
            tc.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
            let next
            run((n) => (next = n), timeout)
            assert.equal(next.deadline, deadline)
            next()
        })
    }
})
