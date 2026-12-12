import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const root = path.join(import.meta.dirname, '..', '..')

const handed_out = new Set()

const unused_port = () =>
    new Promise((resolve, reject) => {
        const server = net.createServer().listen(0, '127.0.0.1', () => {
            const { port } = server.address()
            server.close(() => resolve(port))
        })
        server.on('error', reject)
    })

// the OS may offer a just-released port again before the Haraka it went to binds it
const free_port = async () => {
    let port
    do port = await unused_port()
    while (handed_out.has(port))
    handed_out.add(port)
    return port
}

async function stop(haraka) {
    if (!haraka.exited) {
        const exited = once(haraka.proc, 'exit')
        // SIGTERM would kill Haraka before Node writes its NODE_V8_COVERAGE data
        haraka.proc.kill('SIGINT')
        // a stuck restart makes it ignore SIGINT
        const timer = setTimeout(() => haraka.proc.kill('SIGKILL'), 10000)
        await exited
        clearTimeout(timer)
    }
    fs.rmSync(haraka.dir, { recursive: true, force: true })
}

/**
 * Spawns haraka.js in a temp HARAKA dir, stopped and removed after test `t`.
 *
 * @param {import('node:test').TestContext} t
 * @param {object} opts
 * @param {string} [opts.smtp_ini] appended to smtp.ini after its listen line
 * @param {string[]} [opts.plugins] config/plugins, after process_title
 * @param {Record<string, string>} [opts.plugin_files] plugins/<name>.js sources
 */
export async function start_haraka(t, { smtp_ini = '', plugins = [], plugin_files = {} } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-'))
    fs.mkdirSync(path.join(dir, 'config'))
    fs.mkdirSync(path.join(dir, 'plugins'))
    const port = await free_port()
    const config = {
        'smtp.ini': `listen=127.0.0.1:${port}\n${smtp_ini}`,
        // the logger holds every line back until a plugin is loaded
        plugins: ['process_title', ...plugins, ''].join('\n'),
        'log.ini': '[main]\nlevel=notice\n',
        me: 'localhost\n',
    }
    for (const [name, content] of Object.entries(config)) {
        fs.writeFileSync(path.join(dir, 'config', name), content)
    }
    // connections need its [message] section
    fs.copyFileSync(path.join(root, 'config', 'connection.ini'), path.join(dir, 'config', 'connection.ini'))
    for (const [name, source] of Object.entries(plugin_files)) {
        fs.writeFileSync(path.join(dir, 'plugins', `${name}.js`), source)
    }

    const proc = spawn(process.execPath, [path.join(root, 'haraka.js')], { env: { ...process.env, HARAKA: dir } })
    // exitCode stays null when a signal kills the process
    const haraka = { dir, port, proc, exited: false }
    proc.once('exit', () => (haraka.exited = true))
    let output = ''
    proc.stdout.on('data', (data) => (output += data))
    proc.stderr.on('data', (data) => (output += data))

    haraka.wait_for = async (re) => {
        let match
        while (!(match = re.exec(output))) {
            if (haraka.exited) throw new Error(`haraka exited:\n${output}`)
            await sleep(50)
        }
        return match
    }
    t.after(() => stop(haraka))
    return haraka
}
