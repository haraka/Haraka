import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const README = `Haraka

A Haraka install. Run it with: haraka -c <this directory>

- config/   the configuration: smtp.ini (listeners), plugins (the plugins to run, in order), log.ini,
            me (this server's name), host_list (the domains it accepts mail for)
- plugins/  your own plugins; the plugins Haraka ships stay available
- docs/     the documentation of your plugins

An npm plugin: npm install haraka-plugin-<name> here, then add <name> to config/plugins.
haraka -l -c <dir> lists the plugins available; haraka config check -c <dir> checks the config.
Documentation: https://harakamail.com
`

const PACKAGE_JSON = `${JSON.stringify(
  { name: 'haraka_local', description: 'An SMTP Server', version: '0.0.1', dependencies: {}, license: 'MIT' },
  null,
  2,
)}\n`

const SMTP_INI = `[main]
; worker processes: a number, or cpus (0: one process)
;nodes=0

; one section per listener: host (0.0.0.0), port, tls (starttls; none, implicit), auth (optional; none, required)
[listener:smtp]
port=25
`

const PLUGINS = `# The plugins Haraka runs, in order. haraka -l -c <dir> lists the plugins available, haraka -o -c <dir> the hooks
# each registers, in run order. An npm plugin: npm install haraka-plugin-<name> in the install directory, then add
# <name> here.

# SPF at MAIL; DKIM, ARC and DMARC after DATA; the Authentication-Results field
# spf
# dkim
# arc
# dmarc
# auth_results

# At least one rcpt_to plugin is REQUIRED for inbound email: in_host_list accepts the domains in config/host_list
rcpt_to.in_host_list

# Queue inbound mail by SMTP to the server config/smtp_forward.ini names
queue/smtp_forward
`

const SMTP_FORWARD_INI = `; where queue/smtp_forward sends inbound mail
host=localhost
port=2555
`

const LOG_INI = `[main]
; data, protocol, debug, info, notice, warn, error, crit, alert, emerg
level=info
; text, json or logfmt
format=text
; prefix each line with its time (off when systemd adds one)
timestamps=false
`

// as v3 bin/haraka: -f replaces these; an existing config file is always kept
const REPLACEABLE = new Set(['README', 'package.json'])

/**
 * `haraka -i <root>`: v3's install layout with v4's default config. Into an existing directory it adds only what is
 * missing, as v3 did.
 */
export function install(root: string, force: boolean, io: { out(t: string): void; err(t: string): void }): number {
  const files: Record<string, string> = {
    README,
    'package.json': PACKAGE_JSON,
    'config/smtp.ini': SMTP_INI,
    'config/plugins': PLUGINS,
    'config/smtp_forward.ini': SMTP_FORWARD_INI,
    'config/log.ini': LOG_INI,
    'config/me': `${os.hostname()}\n`,
    'config/host_list': `${os.hostname()}\n`,
  }
  for (const dir of ['config', 'plugins', 'docs']) fs.mkdirSync(path.join(root, dir), { recursive: true })
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name)
    try {
      fs.writeFileSync(file, text, { flag: force && REPLACEABLE.has(name) ? 'w' : 'wx' })
      io.out(`created ${file}\n`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      io.err(`kept ${file}: it exists\n`)
    }
  }
  return 0
}
