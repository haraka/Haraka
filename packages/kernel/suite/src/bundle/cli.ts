#!/usr/bin/env node
import { parseArgs } from 'node:util'
import type { DnsResolver } from 'haraka/core'
import { selfSignedCertificate } from '#onboard'
import { systemResolver } from 'haraka'
import { usageFor } from 'haraka/extension'
import { type PortPlan, type QuickstartSeams, quickstart } from './quickstart.ts'

export const QUICKSTART_USAGE = `usage: haraka quickstart <domain> [options]

  --dir <path>         install root to create (default ./haraka-<domain>)
  --host <name>        the server's host name (default mail.<domain>)
  --admin <address>    first operator (default admin@<domain>)
  --password <secret>  its password (default: generated and printed once)
  --password-file <path>
                      write the password to this file (mode 0600) instead of the output
  --ip <address>       a public IPv4/IPv6 address of the server (repeatable): SPF, A/AAAA, PTR check
  --listen <address>   bind address (default :: with an IPv6 --ip, else 0.0.0.0)
  --blob pack|fs       blob store: segment files (default) or one file per message
  --port-offset <n>    add n to every port (25 → 25+n, ...), for a trial without root
  --no-doctor          skip the DNS check
  --no-start-hint      omit how to start the server (the Docker image starts it)
  --force              overwrite an existing install`

export interface QuickstartIo {
  /** The bin the user ran, named in the usage text; default `haraka`. */
  readonly command?: string
  readonly out: (text: string) => void
  readonly err: (text: string) => void
  /** The doctor's DNS; default the system resolver. */
  readonly dns?: DnsResolver
  /** Builds the browser apps of this checkout; default `buildUiPackages()`. */
  readonly buildUi?: QuickstartSeams['buildUi']
}

/** `haraka quickstart …`; returns the exit code. */
export async function runQuickstartCli(argv: readonly string[], io: QuickstartIo): Promise<number> {
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse(argv)
  } catch (err) {
    io.err(`${(err as Error).message}\n${usageFor(io, QUICKSTART_USAGE)}\n`)
    return 2
  }
  const { values, positionals } = parsed
  const domain = positionals[0]
  if (values.help || !domain || positionals.length > 1) {
    ;(values.help ? io.out : io.err)(`${usageFor(io, QUICKSTART_USAGE)}\n`)
    return values.help ? 0 : 2
  }
  const offset = values['port-offset']
  if (offset !== undefined && !/^\d{1,5}$/.test(offset)) {
    io.err(`--port-offset must be a number\n`)
    return 2
  }
  const blob = values.blob ?? 'pack'
  if (blob !== 'pack' && blob !== 'fs') {
    io.err('--blob must be pack or fs\n')
    return 2
  }
  const ports: PortPlan = offset === undefined ? 'standard' : { offset: Number(offset) }
  const ips = values.ip ?? []
  let dns: DnsResolver | null = null
  if (!values['no-doctor']) dns = io.dns ?? systemResolver()
  try {
    await quickstart(
      {
        domain,
        dir: values.dir ?? `haraka-${domain}`,
        ports,
        blob,
        ipv4: ips.filter((ip) => !ip.includes(':')),
        ipv6: ips.filter((ip) => ip.includes(':')),
        ...(values.host ? { host: values.host } : {}),
        ...(values.admin ? { admin: values.admin } : {}),
        ...(values.password ? { password: values.password } : {}),
        ...(values['password-file'] ? { passwordFile: values['password-file'] } : {}),
        ...(values.listen ? { listen: values.listen } : {}),
        ...(values.force ? { force: true } : {}),
        ...(values['no-start-hint'] ? { startHint: false } : {}),
      },
      {
        certificate: (names) => selfSignedCertificate(names),
        dns,
        out: io.out,
        buildUi: io.buildUi,
      },
    )
    return 0
  } catch (err) {
    io.err(`${(err as Error).message}\n`)
    return 1
  }
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      host: { type: 'string' },
      admin: { type: 'string' },
      password: { type: 'string' },
      'password-file': { type: 'string' },
      ip: { type: 'string', multiple: true },
      listen: { type: 'string' },
      blob: { type: 'string' },
      'port-offset': { type: 'string' },
      'no-doctor': { type: 'boolean' },
      'no-start-hint': { type: 'boolean' },
      force: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  })
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  process.exitCode = await runQuickstartCli(args[0] === 'quickstart' ? args.slice(1) : args, {
    out: (t) => void process.stdout.write(t),
    err: (t) => void process.stderr.write(t),
  })
}
