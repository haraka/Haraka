import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { V3_PORT_BASE } from './ports.ts'

export interface Instance {
  name: string
  port: number
  plugins: string[]
  /** extra config files, name -> contents */
  config?: Record<string, string>
  tls?: boolean
}

export const noopCount = 50

/** bench/ec2 sets 0.0.0.0, so a load generator on another host reaches the servers */
export const listenHost = () => process.env.BENCH_LISTEN_HOST ?? '127.0.0.1'

/** the plugin sets of 05 §8.4 item 2; config as in 05 §1. Fixed ports (bench/lib/ports.ts), one per instance. */
export const instances: Instance[] = [
  { name: 'none', port: V3_PORT_BASE, plugins: ['perfstats', 'rcpt_to.in_host_list', 'queue_drain'] },
  {
    name: 'real',
    port: V3_PORT_BASE + 1,
    plugins: [
      'perfstats',
      'process_title',
      'access',
      'early_talker',
      'helo.checks',
      'rcpt_to.in_host_list',
      'record_envelope_addresses',
      'data.signatures',
      'attachment',
      'bounce',
      'dkim',
      'headers',
      'queue_drain',
    ],
    // nothing in the realistic set may do network I/O
    config: { 'helo.checks.ini': '[check]\nforward_dns=false\nrdns_match=false\n[skip]\nprivate_ip=false\n' },
  },
  {
    name: 'noop50',
    port: V3_PORT_BASE + 2,
    plugins: [
      'perfstats',
      ...Array.from({ length: noopCount }, (_, i) => `noop_${i}`),
      'rcpt_to.in_host_list',
      'queue_drain',
    ],
  },
  {
    name: 'tls',
    port: V3_PORT_BASE + 3,
    plugins: ['perfstats', 'tls', 'rcpt_to.in_host_list', 'queue_drain'],
    tls: true,
  },
]

export const v3Dir = path.join(import.meta.dirname, '..', 'v3')
export const harakaBin = path.join(v3Dir, 'node_modules', 'Haraka', 'bin', 'haraka')

export interface SetupTools {
  /** runs a command, throwing on failure */
  exec: (command: string, args: string[]) => void
}

export const realTools: SetupTools = {
  exec: (command, args) => {
    execFileSync(command, args, { stdio: 'pipe' })
  },
}

/** creates one Haraka v3 instance with `haraka -i`, then writes the benchmark config and plugins */
export function writeInstance(inst: Instance, root: string, tools: SetupTools = realTools): string {
  const dir = path.join(root, inst.name)
  fs.rmSync(dir, { recursive: true, force: true })
  tools.exec(process.execPath, [harakaBin, '-i', dir])
  const config = path.join(dir, 'config')
  const plugins = path.join(dir, 'plugins')
  fs.mkdirSync(config, { recursive: true })
  fs.mkdirSync(plugins, { recursive: true })
  const files: Record<string, string> = {
    'log.ini': '[main]\nlevel=warn\ntimestamps=false\nformat=default\n',
    'smtp.ini': `[main]\nlisten=${listenHost()}:${inst.port}\ninactivity_timeout=600\n`,
    me: 'bench.local\n',
    host_list: 'example.com\n',
    plugins: `${inst.plugins.join('\n')}\n`,
    ...inst.config,
  }
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(config, name), text)
  for (const p of ['perfstats', 'queue_drain'])
    fs.copyFileSync(path.join(v3Dir, 'plugins', `${p}.js`), path.join(plugins, `${p}.js`))
  for (const p of inst.plugins.filter((n) => n.startsWith('noop_'))) {
    fs.copyFileSync(path.join(v3Dir, 'plugins', 'noop.js'), path.join(plugins, `${p}.js`))
  }
  if (inst.tls) {
    tools.exec('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '3650',
      '-subj',
      '/CN=bench.local',
      '-keyout',
      path.join(config, 'tls_key.pem'),
      '-out',
      path.join(config, 'tls_cert.pem'),
    ])
  }
  return dir
}

export function setup(root = path.join(v3Dir, 'work'), tools: SetupTools = realTools, bin = harakaBin): string[] {
  if (!fs.existsSync(bin)) tools.exec('npm', ['ci', '--prefix', v3Dir, '--no-audit', '--no-fund'])
  return instances.map((inst) => writeInstance(inst, root, tools))
}

if (import.meta.main) for (const dir of setup()) process.stdout.write(`v3 instance: ${dir}\n`)
