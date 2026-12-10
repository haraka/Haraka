import fs from 'node:fs'
import path from 'node:path'
import { V4_PORT_BASE } from './ports.ts'
import type { ServerCommand } from './server.ts'
import type { Target } from './targets.ts'
import { type Instance, instances, listenHost, v3Dir } from './v3.ts'

const repo = path.join(import.meta.dirname, '..', '..')
export const v4Root = path.join(repo, '.work', 'bench-v4')
/** The `haraka` bin: it runs haraka-suite's CLI, which the mailbox bench's store needs. */
export const v4Cli = path.join(repo, 'packages', 'kernel', 'haraka', 'src', 'bin.ts')
const fixtures = path.join(repo, 'test', 'fixtures', 'tls')

/** v4 listens beside v3 (bench/lib/ports.ts), one port per plugin set, so a v3 instance can stay up at the same time. */
export const v4Port = (inst: Instance) => V4_PORT_BASE + instances.indexOf(inst)

/** v3 plugins v4 replaces natively: the `tls` plugin is STARTTLS, which the v4 listener does itself. */
const NATIVE = new Set(['tls'])

/**
 * One v4 instance per v3 plugin set (05 §8.4): the same config/plugins list and the same plugin files, run by the
 * v4 legacy stage. Bundled v3 plugins are copied from the pinned Haraka 3.4.2 and npm plugins resolve through a
 * `node_modules` link to bench/v3's, so both servers run identical plugin code.
 */
export function writeV4Instance(inst: Instance, root = v4Root, v3Modules = path.join(v3Dir, 'node_modules')): string {
  const dir = path.join(root, inst.name)
  fs.rmSync(dir, { recursive: true, force: true })
  const config = path.join(dir, 'config')
  const plugins = path.join(dir, 'plugins')
  fs.mkdirSync(config, { recursive: true })
  fs.mkdirSync(plugins, { recursive: true })
  const list = inst.plugins.filter((p) => !NATIVE.has(p))
  const files: Record<string, string> = {
    'log.ini': '[main]\nlevel=warn\nformat=text\n',
    'smtp.ini': `[main]\nnodes=0\nidle_timeout=600s\n[listener:smtp]\nhost=${listenHost()}\nport=${v4Port(inst)}\ntls=${inst.tls ? 'starttls' : 'none'}\nauth=none\nmax_connections=0\nmax_connections_per_ip=0\n`,
    'http.ini': '[main]\nenabled=false\n',
    me: 'bench.local\n',
    host_list: 'example.com\n',
    plugins: `${list.join('\n')}\n`,
    ...inst.config,
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(config, name), text)
  for (const p of ['perfstats', 'queue_drain'])
    fs.copyFileSync(path.join(v3Dir, 'plugins', `${p}.js`), path.join(plugins, `${p}.js`))
  for (const p of list.filter((n) => n.startsWith('noop_')))
    fs.copyFileSync(path.join(v3Dir, 'plugins', 'noop.js'), path.join(plugins, `${p}.js`))
  const bundled = path.join(v3Modules, 'Haraka', 'plugins')
  for (const p of [...list, 'rcpt_to.host_list_base']) {
    const file = path.join(bundled, `${p}.js`)
    if (fs.existsSync(file)) fs.copyFileSync(file, path.join(plugins, `${p}.js`))
  }
  fs.symlinkSync(v3Modules, path.join(dir, 'node_modules'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"bench-v4","private":true}\n')
  if (inst.tls) {
    fs.copyFileSync(path.join(fixtures, 'key.pem'), path.join(config, 'tls_key.pem'))
    fs.copyFileSync(path.join(fixtures, 'cert.pem'), path.join(config, 'tls_cert.pem'))
  }
  return dir
}

/** The v4 target for bench/run.ts: `haraka -c <instance>`, perfstats samples into `statsDir`. */
export function v4Target(root = v4Root, cli = v4Cli): Target {
  return {
    name: 'v4',
    prepare(plugins, statsDir) {
      const inst = instances.find((i) => i.name === plugins)
      if (!inst) return { unavailable: `no v4 instance for plugin set "${plugins}"` }
      const dir = path.join(root, inst.name)
      if (!fs.existsSync(dir)) return { unavailable: 'v4 instances not set up: run node bench/v4-setup.ts' }
      const command: ServerCommand = {
        command: process.execPath,
        args: [cli, '-c', dir],
        env: { PERFSTATS_DIR: statsDir },
      }
      return { port: v4Port(inst), command }
    },
  }
}
