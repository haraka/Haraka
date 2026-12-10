import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { usageFor, wantsHelp } from './usage.ts'
import type { V3Io } from './v3-cli.ts'

const PLUGIN_USAGE = `usage: haraka -p <name> [options]

Scaffold a new Haraka plugin under <dir>/plugins/.

options:
  -p, --plugin <name>      plugin name (repeatable)
  -c, --configs <dir>      target install directory (default: .)
      --check              generate a v4 defineCheck plugin instead of definePlugin
      --legacy             generate a v3-style CommonJS plugin (exports.register)
  -f, --force              overwrite existing files
  -h, --help               show this help`

export interface ScaffoldPluginOptions {
  readonly name: string
  /** Install root (the directory containing `plugins/`, `config/`, `docs/`, `test/`). */
  readonly root: string
  /** Write a v3-style CommonJS plugin (`exports.register` + `register_hook`) instead of a v4 TypeScript plugin. */
  readonly legacy?: boolean
  /** Generate a v4 `defineCheck` template instead of `definePlugin` (native mode only). */
  readonly check?: boolean
  /** Overwrite existing files. */
  readonly force?: boolean
}

export interface ScaffoldResult {
  readonly code: number
  readonly files: readonly string[]
}

const VALID_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Validates a plugin name before touching the filesystem: rejects empty names, path separators, `..` traversal,
 * leading/trailing dots and control characters.
 */
export function validatePluginName(name: string): string | null {
  if (name === '') return 'plugin name must not be empty'
  if (name.includes('/') || name.includes('\\')) return `invalid plugin name '${name}': path separators are not allowed`
  if (name.includes('..')) return `invalid plugin name '${name}': '..' is not allowed`
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return `invalid plugin name '${name}': control characters are not allowed`
  }
  if (!VALID_NAME.test(name) || name.endsWith('.')) {
    return `invalid plugin name '${name}': use letters, digits, '.', '_' or '-' (starting with a letter or digit)`
  }
  return null
}

function nativePluginSource(name: string): string {
  return `import { definePlugin, reject } from 'haraka'

/** Configuration loaded from \`config/${name}.ini\`. */
export const configShape = {
  main: {
    enabled: 'bool=true',
    reject_domain: 'string=',
  },
} as const

export default definePlugin({
  name: '${name}',
  config: { file: '${name}.ini', schema: configShape },
  hooks: {
    mail(ctx, from) {
      if (!ctx.config.main.enabled) return
      const blocked = ctx.config.main.reject_domain.toLowerCase()
      if (blocked !== '' && from.host.toLowerCase() === blocked) {
        ctx.results.add({ fail: \`blocked domain \${blocked}\` })
        return reject(550, '5.7.1', \`Mail from \${blocked} is not accepted\`)
      }
      ctx.results.add({ pass: from.host || 'null-sender' })
    },
  },
})
`
}

function nativeCheckSource(name: string): string {
  return `import { defineCheck } from 'haraka'

/** Configuration loaded from \`config/${name}.ini\`. */
export const configShape = {
  main: {
    enabled: 'bool=true',
    reject_domain: 'string=',
  },
} as const

export default defineCheck({
  name: '${name}',
  phase: 'mail',
  needs: ['envelope.mailFrom'],
  config: { file: '${name}.ini', schema: configShape },
  defaults: {
    'result=fail': 'reject 550 5.7.1 Sender policy failed',
  },
  run(ctx, { mailFrom }) {
    if (!ctx.config.main.enabled) return { result: 'skip' }
    const blocked = ctx.config.main.reject_domain.toLowerCase()
    if (blocked !== '' && mailFrom.host.toLowerCase() === blocked) {
      return { result: 'fail', domain: blocked }
    }
    return { result: 'pass', domain: mailFrom.host }
  },
})
`
}

function nativeTestSource(name: string): string {
  return `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createServer } from 'haraka'
import plugin from '../plugins/${name}.ts'

describe('${name} plugin', () => {
  it('accepts normal mail and rejects the configured blocked domain', async () => {
    const server = await createServer({
      config: {
        smtp: { main: { host_list: ['example.com'] }, 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
        http: { main: { enabled: false } },
        log: { main: { level: 'emerg' } },
        '${name}': { main: { enabled: true, reject_domain: 'blocked.example' } },
        plugins: ['${name}'],
      },
      plugins: [plugin],
    })
    try {
      const conn = server.inject('mx')
      assert.match(Buffer.from(await conn.read()).toString(), /^220 /)
      conn.write('EHLO test.example\\r\\n')
      assert.match(Buffer.from(await conn.read()).toString(), /^250-/)
      conn.write('MAIL FROM:<ok@sender.example>\\r\\n')
      assert.match(Buffer.from(await conn.read()).toString(), /^250 /)
      conn.write('RSET\\r\\n')
      assert.match(Buffer.from(await conn.read()).toString(), /^250 /)
      conn.write('MAIL FROM:<bad@blocked.example>\\r\\n')
      assert.match(Buffer.from(await conn.read()).toString(), /^550 /)
      await conn.end()
    } finally {
      await server.close()
    }
  })
})
`
}

function legacyPluginSource(name: string): string {
  const ident = name.replace(/[^A-Za-z0-9_]/g, '_')
  return `// ${name}

exports.register = function () {
  this.load_${ident}_ini()
  this.register_hook('mail', 'check_mail_from')
}

exports.load_${ident}_ini = function () {
  this.cfg = this.config.get('${name}.ini', { booleans: ['+main.enabled'] }, () => {
    this.load_${ident}_ini()
  })
}

exports.check_mail_from = function (next, connection, params) {
  if (!this.cfg.main.enabled) return next()
  const from = params[0]
  const blocked = (this.cfg.main.reject_domain || '').toLowerCase()
  if (blocked && from && from.host && from.host.toLowerCase() === blocked) {
    connection.transaction.results.add(this, { fail: \`blocked domain \${blocked}\` })
    return next(DENY, \`Mail from \${blocked} is not accepted\`)
  }
  connection.transaction.results.add(this, { pass: from ? from.host : 'null-sender' })
  return next()
}
`
}

function legacyTestSource(name: string): string {
  return `import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fs from 'node:fs'
import path from 'node:path'

describe('${name} legacy plugin', () => {
  it('exports register and hook handler', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'plugins', '${name}.js'), 'utf8')
    assert.match(src, /exports\\.register\\s*=/)
    assert.match(src, /register_hook\\('mail'/)
  })
})
`
}

function pluginReadme(name: string, legacy: boolean, check: boolean): string {
  const kind = legacy ? 'legacy v3 JavaScript' : check ? 'v4 native check' : 'v4 native TypeScript'
  const file = legacy ? `plugins/${name}.js` : `plugins/${name}.ts`
  return `# ${name}

A ${kind} plugin for Haraka v4 (\`${file}\`).

## Enable

Add \`${name}\` to \`config/plugins\`.

## Configuration

\`config/${name}.ini\`:

\`\`\`ini
[main]
enabled = true
reject_domain =
\`\`\`

## Test

\`\`\`sh
haraka -t ${name} -c .
\`\`\`
`
}

/**
 * `haraka -p <name>` / `--plugin <name>`: scaffolds a plugin, its `node:test` test file, and its markdown README
 * under `<root>`. Refuses to overwrite existing files unless `force` is set.
 */
export function scaffoldPlugin(opts: ScaffoldPluginOptions, io: Pick<V3Io, 'out' | 'err'>): ScaffoldResult {
  const invalid = validatePluginName(opts.name)
  if (invalid !== null) {
    io.err(`error: ${invalid}\n`)
    return { code: 2, files: [] }
  }
  const legacy = opts.legacy === true
  const check = !legacy && opts.check === true
  const root = path.resolve(opts.root)
  const ext = legacy ? 'js' : 'ts'
  const targets: readonly { readonly file: string; readonly content: string }[] = [
    {
      file: path.join(root, 'plugins', `${opts.name}.${ext}`),
      content: legacy
        ? legacyPluginSource(opts.name)
        : check
          ? nativeCheckSource(opts.name)
          : nativePluginSource(opts.name),
    },
    {
      file: path.join(root, 'test', `${opts.name}.test.${ext}`),
      content: legacy ? legacyTestSource(opts.name) : nativeTestSource(opts.name),
    },
    {
      file: path.join(root, 'docs', 'plugins', `${opts.name}.md`),
      content: pluginReadme(opts.name, legacy, check),
    },
  ]

  if (!opts.force) {
    const existing = targets.filter((t) => fs.existsSync(t.file)).map((t) => t.file)
    if (existing.length > 0) {
      for (const f of existing) io.err(`error: file exists '${f}' (pass --force to overwrite)\n`)
      return { code: 1, files: [] }
    }
  }

  const written: string[] = []
  for (const t of targets) {
    fs.mkdirSync(path.dirname(t.file), { recursive: true })
    fs.writeFileSync(t.file, t.content, 'utf8')
    written.push(t.file)
  }

  io.out(`Plugin ${opts.name} created (${legacy ? 'legacy v3 JS' : check ? 'v4 native check' : 'v4 native TS'})\n`)
  io.out(`  plugin: ${targets[0]?.file}\n`)
  io.out(`  test:   ${targets[1]?.file}\n`)
  io.out(`  docs:   ${targets[2]?.file}\n`)
  io.out(`Add '${opts.name}' to: ${path.join(root, 'config', 'plugins')}\n`)
  return { code: 0, files: written }
}

/** CLI entry for `haraka -p <name>` / `--plugin <name>`. */
export function runPluginCli(argv: readonly string[], io: Pick<V3Io, 'command' | 'out' | 'err'>): number {
  let values: {
    plugin?: string[]
    config?: string
    configs?: string
    force?: boolean
    legacy?: boolean
    check?: boolean
  }
  if (wantsHelp(argv)) {
    io.out(`${usageFor(io, PLUGIN_USAGE)}\n`)
    return 0
  }
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        plugin: { type: 'string', short: 'p', multiple: true },
        config: { type: 'string', short: 'c' },
        configs: { type: 'string' },
        force: { type: 'boolean', short: 'f', default: false },
        legacy: { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
      },
    })
    values = parsed.values
  } catch (err) {
    io.err(`error: ${(err as Error).message}\n${usageFor(io, PLUGIN_USAGE)}\n`)
    return 2
  }
  const names = values.plugin ?? []
  if (names.length === 0) {
    io.err(`error: -p / --plugin requires a plugin name\n${usageFor(io, PLUGIN_USAGE)}\n`)
    return 2
  }
  const baseDir = path.resolve(values.configs ?? values.config ?? '.')
  const root = path.basename(baseDir) === 'config' ? path.dirname(baseDir) : baseDir
  for (const name of names) {
    const res = scaffoldPlugin(
      {
        name,
        root,
        legacy: values.legacy === true,
        check: values.check === true,
        force: values.force === true,
      },
      io,
    )
    if (res.code !== 0) return res.code
  }
  return 0
}
