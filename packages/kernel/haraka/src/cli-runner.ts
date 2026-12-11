import diagnostics_channel from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { parseIni } from '@haraka/config/schema'
import { type DecidedBy, type PluginBinding, type Reply, type Session, type Transaction, parsePluginsFile } from '#core'
import type { MimePart, MimeTree } from '@haraka/message-index'
import type { MimeBody } from './smtp/hooks.ts'
import { date_to_str } from '@haraka/utils'
import { createServer } from './create-server.ts'
import { definePlugin } from './define.ts'
import { usageFor, wantsHelp } from './usage.ts'
import type { V3Io } from './v3-cli.ts'

const BEFORE_PLUGIN = '__haraka_test_before'
const AFTER_PLUGIN = '__haraka_test_after'
const INTERNAL_PLUGINS = new Set([BEFORE_PLUGIN, AFTER_PLUGIN])

const TEST_USAGE = `usage: haraka -t <plugin> [options]

Run one or more plugins (or 'all' from config/plugins) against a simulated in-process SMTP transaction.

options:
  -t, --test <plugin>       plugin name to test, or 'all' (repeatable or comma-separated)
  -c, --configs <dir>       path to config / install directory (default: .)
      --ip <ip>             remote IP address (default: 127.0.0.1)
      --helo <host>         use HELO with this hostname
      --ehlo <host>         use EHLO with this hostname (default: test.example.com)
      --envfrom <addr>      MAIL FROM address (default: test@example.com)
      --envrcpt <addr>      RCPT TO address (repeatable or comma-separated; default: test@example.com)
      --message <file|->    message file path, or '-' for stdin
      --set-relay           set session relaying = true
      --skip-deny           override refusals and continue running subsequent hooks
      --skip-plugins <list> plugins to exclude (repeatable or comma-separated)
      --dump-mime           print parsed MIME structure and decoded text parts
      --dump-stream         print final message bytes (including added headers)
      --showformat <fmt>    output format: text (default) or json
      --json                shorthand for --showformat json
  -h, --help                show this help`

export interface TestCliIo extends Pick<V3Io, 'command' | 'out' | 'err'> {
  readonly stdin?: () => Promise<Buffer>
}

export interface TestPluginOptions {
  readonly plugins: readonly string[]
  readonly configDir: string
  readonly ip?: string
  readonly helo?: string
  readonly ehlo?: string
  readonly envfrom?: string
  readonly envrcpt?: readonly string[]
  readonly message?: string
  readonly setRelay?: boolean
  readonly skipDeny?: boolean
  readonly skipPlugins?: readonly string[]
  readonly dumpMime?: boolean
  readonly dumpStream?: boolean
  readonly format?: 'text' | 'json'
}

export interface HookTrace {
  readonly hook: string
  readonly plugin: string
  readonly durationMs: number
  readonly async: boolean
}

export interface DecisionTrace {
  readonly plugin: string
  readonly hook: string
  readonly reason: string
  readonly rule?: string
  readonly replyCode?: number
  readonly replyText?: string
  readonly findings?: readonly { readonly check: string; readonly key: string; readonly value: unknown }[]
  readonly skipped?: boolean
}

export interface PhaseTrace {
  readonly phase: string
  readonly command?: string
  readonly replyCode: number
  readonly replyLines: readonly string[]
  readonly hooks: HookTrace[]
  readonly decisions: DecisionTrace[]
  readonly errors: { readonly hook: string; readonly plugin: string; readonly message: string }[]
}

export interface DumpedMimePart {
  readonly section: string
  readonly contentType: string
  readonly transferEncoding: string
  readonly disposition: string | null
  readonly size: number
  readonly lines: number | null
  readonly bodyText?: string
  readonly children: readonly DumpedMimePart[]
  readonly message?: DumpedMimePart
}

export interface TestRunReport {
  readonly outcome: 'accepted' | 'rejected' | 'tempfailed'
  readonly plugins: readonly string[]
  readonly connection: {
    readonly ip: string
    readonly verb: 'HELO' | 'EHLO'
    readonly helo: string
    readonly relaying: boolean
  }
  readonly envelope: {
    readonly from: string
    readonly to: readonly string[]
  }
  readonly phases: readonly PhaseTrace[]
  readonly results: {
    readonly session: Readonly<Record<string, unknown>>
    readonly transaction: Readonly<Record<string, unknown>>
  }
  readonly notes: {
    readonly session: Readonly<Record<string, unknown>>
    readonly transaction: Readonly<Record<string, unknown>>
  }
  readonly mime?: DumpedMimePart
  readonly stream?: string
}

const splitList = (items: readonly string[] | undefined): string[] =>
  (items ?? [])
    .flatMap((item) => item.split(','))
    .map((s) => s.trim())
    .filter(Boolean)

async function readStream(stream: AsyncIterable<Buffer | Uint8Array | string>): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

function defaultMessage(from: string, rcpts: readonly string[]): Buffer {
  const toHeader = rcpts.map((r) => `<${r}>`).join(', ')
  return Buffer.from(
    [
      `From: <${from}>`,
      `To: ${toHeader}`,
      'Subject: Haraka plugin test message',
      `Date: ${date_to_str(new Date())}`,
      'Message-ID: <haraka-test@localhost>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'This is a test message generated by haraka --test.',
      '',
    ].join('\r\n'),
    'utf8',
  )
}

/** Normalizes CRLF line endings and applies SMTP dot-stuffing + terminating `<CRLF>.<CRLF>`. */
function encodeSmtpData(raw: Buffer): Buffer {
  const text = raw.toString('latin1').replace(/\r\n|\r|\n/g, '\r\n')
  const stuffed = text.replace(/(^|\r\n)\./g, '$1..')
  const ending = stuffed.endsWith('\r\n') ? '.\r\n' : '\r\n.\r\n'
  return Buffer.from(`${stuffed}${ending}`, 'latin1')
}

function parseSmtpReply(buf: Uint8Array): { code: number; lines: string[] } {
  const raw = Buffer.from(buf).toString('utf8').replace(/\r\n/g, '\n').trimEnd()
  if (raw === '') return { code: 0, lines: [] }
  let code = 0
  const lines: string[] = []
  for (const line of raw.split('\n')) {
    const m = /^(\d{3})[ -]?(.*)$/.exec(line)
    if (m) {
      code = Number(m[1])
      lines.push(m[2] as string)
    }
  }
  return { code, lines }
}

function safeJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Error) return value.message
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length} bytes>`
  if (typeof value !== 'object') return undefined
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  if (Array.isArray(value)) return value.map((item) => safeJsonValue(item, seen))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) {
    const cleaned = safeJsonValue(v, seen)
    if (cleaned !== undefined) out[k] = cleaned
  }
  return out
}

function extractResults(storeHolder: unknown): Record<string, unknown> {
  const store = (storeHolder as { store?: Record<string, Record<string, unknown>> } | null)?.store
  if (!store || typeof store !== 'object') return {}
  const out: Record<string, unknown> = {}
  for (const [plugin, entry] of Object.entries(store)) {
    if (INTERNAL_PLUGINS.has(plugin) || !entry || typeof entry !== 'object') continue
    const cleaned: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(entry)) {
      if (k === 'human' || k === 'human_html') continue
      if (Array.isArray(v) && v.length === 0) continue
      const safe = safeJsonValue(v)
      if (safe !== undefined) cleaned[k] = safe
    }
    if (Object.keys(cleaned).length > 0) out[plugin] = cleaned
  }
  return out
}

function extractNotes(legacyNotes: Record<string, unknown> | undefined, isSession: boolean): Record<string, unknown> {
  if (!legacyNotes) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(legacyNotes)) {
    // SmtpSession initializes `notes.tls = {}`; skip it when untouched
    if (isSession && k === 'tls' && typeof v === 'object' && v !== null && Object.keys(v).length === 0) continue
    const safe = safeJsonValue(v)
    if (safe !== undefined) out[k] = safe
  }
  return out
}

function formatContentType(part: MimePart): string {
  const base = `${part.contentType.type}/${part.contentType.subtype}`
  const params = Object.entries(part.contentType.params).map(([k, v]) => `${k}=${v}`)
  return params.length > 0 ? `${base}; ${params.join('; ')}` : base
}

async function decodeTextPart(tree: MimeTree, part: MimePart): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of tree.decoded(part)) chunks.push(chunk)
  const buf = Buffer.concat(chunks)
  const charset = part.contentType.params.charset ?? 'utf-8'
  try {
    return new TextDecoder(charset).decode(buf)
  } catch {
    return new TextDecoder('utf-8').decode(buf)
  }
}

async function dumpMimePart(tree: MimeTree, part: MimePart): Promise<DumpedMimePart> {
  const children: DumpedMimePart[] = []
  for (const child of part.children) children.push(await dumpMimePart(tree, child))
  const bodyText = part.contentType.type === 'text' ? await decodeTextPart(tree, part) : undefined
  const message = part.message ? await dumpMimePart(tree, part.message) : undefined
  return {
    section: part.section || 'root',
    contentType: formatContentType(part),
    transferEncoding: part.transferEncoding,
    disposition: part.disposition ? part.disposition.type : null,
    size: part.size,
    lines: part.lines,
    ...(bodyText === undefined ? {} : { bodyText }),
    children,
    ...(message === undefined ? {} : { message }),
  }
}

function serializeBinding(b: PluginBinding): string {
  const pairs: string[] = []
  if (b.on_error !== undefined) pairs.push(`on_error=${b.on_error}`)
  if (b.timeout_ms !== undefined) pairs.push(`timeout_ms=${b.timeout_ms}`)
  for (const [k, v] of Object.entries(b.args)) pairs.push(`${k}=${v}`)
  return pairs.length > 0 ? `${b.plugin} ${pairs.join(' ')}` : b.plugin
}

function buildOverlaySmtpIni(userConfigDir: string): { ini: string; listener: string } {
  const userIniPath = path.join(userConfigDir, 'smtp.ini')
  const parsed = fs.existsSync(userIniPath)
    ? (parseIni('smtp.ini', fs.readFileSync(userIniPath, 'utf8')).value as Record<string, Record<string, unknown>>)
    : {}
  const sections: string[] = []
  const main: Record<string, unknown> = { ...(parsed.main ?? {}), nodes: '0', early_talker_delay: '0ms' }
  delete main.listen
  delete main.port
  delete main.listen_host
  delete main.smtps_port

  const emitSection = (name: string, obj: Record<string, unknown>) => {
    sections.push(`[${name}]`)
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined || v === null) continue
      if (Array.isArray(v)) {
        for (const item of v) sections.push(`${k}[] = ${String(item)}`)
      } else {
        sections.push(`${k} = ${String(v)}`)
      }
    }
    sections.push('')
  }

  emitSection('main', main)
  if (parsed.headers) emitSection('headers', parsed.headers)
  if (parsed.xclient) emitSection('xclient', parsed.xclient)

  const listenerNames = Object.keys(parsed)
    .filter((k) => k.startsWith('listener:'))
    .map((k) => k.slice('listener:'.length))
  const names = listenerNames.length > 0 ? listenerNames : ['smtp']
  for (const name of names) {
    emitSection(`listener:${name}`, {
      host: '127.0.0.1',
      port: 0,
      tls: 'none',
      auth: 'optional',
      sender_check: 'false',
    })
  }
  return { ini: sections.join('\n'), listener: names[0] as string }
}

interface OverlayEnv {
  readonly tmpRoot: string
  readonly tmpConfig: string
  readonly listener: string
  readonly testedPlugins: readonly string[]
  cleanup(): void
}

function prepareOverlay(
  userConfigDir: string,
  requested: readonly string[],
  skipPlugins: readonly string[],
): OverlayEnv {
  const resolved = path.resolve(userConfigDir)
  const nestedConfig = path.join(resolved, 'config')
  const actualConfigDir = fs.existsSync(nestedConfig) ? nestedConfig : resolved
  const userRoot = path.basename(actualConfigDir) === 'config' ? path.dirname(actualConfigDir) : actualConfigDir

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'haraka-cli-test-'))
  const tmpConfig = path.join(tmpRoot, 'config')
  fs.mkdirSync(tmpConfig, { recursive: true })

  for (const entry of ['plugins', 'node_modules', 'package.json', 'docs']) {
    const src = path.join(userRoot, entry)
    if (fs.existsSync(src)) fs.symlinkSync(src, path.join(tmpRoot, entry))
  }

  const overridden = new Set(['plugins', 'services', 'http.ini', 'smtp.ini', 'log.ini', 'queue.ini'])
  if (fs.existsSync(actualConfigDir)) {
    for (const entry of fs.readdirSync(actualConfigDir)) {
      if (overridden.has(entry)) continue
      fs.symlinkSync(path.join(actualConfigDir, entry), path.join(tmpConfig, entry))
    }
  }

  const { ini, listener } = buildOverlaySmtpIni(actualConfigDir)
  fs.writeFileSync(path.join(tmpConfig, 'smtp.ini'), ini, 'utf8')
  fs.writeFileSync(path.join(tmpConfig, 'services'), 'smtp\n', 'utf8')
  fs.writeFileSync(path.join(tmpConfig, 'http.ini'), '[main]\nenabled = false\n', 'utf8')
  fs.writeFileSync(path.join(tmpConfig, 'log.ini'), '[main]\nlevel = emerg\n', 'utf8')

  const skip = new Set(skipPlugins)
  const pluginLines: string[] = ['[server]', BEFORE_PLUGIN]
  const testedPlugins: string[] = []

  if (requested.length === 1 && requested[0] === 'all') {
    const pluginsFile = path.join(actualConfigDir, 'plugins')
    const raw = fs.existsSync(pluginsFile) ? fs.readFileSync(pluginsFile, 'utf8') : ''
    const parsed = parsePluginsFile(raw)
    let currentScope = 'server:*'
    for (const binding of parsed.bindings) {
      if (skip.has(binding.plugin)) continue
      const scopeKey = `${binding.scope.kind}:${binding.scope.name}`
      if (scopeKey !== currentScope) {
        pluginLines.push(binding.scope.kind === 'server' ? '[server]' : `[${binding.scope.kind}:${binding.scope.name}]`)
        currentScope = scopeKey
      }
      pluginLines.push(serializeBinding(binding))
      testedPlugins.push(binding.plugin)
    }
  } else {
    for (const name of requested) {
      if (skip.has(name)) continue
      pluginLines.push(name)
      testedPlugins.push(name)
    }
  }

  pluginLines.push('[server]', AFTER_PLUGIN)
  fs.writeFileSync(path.join(tmpConfig, 'plugins'), `${pluginLines.join('\n')}\n`, 'utf8')

  return {
    tmpRoot,
    tmpConfig,
    listener,
    testedPlugins,
    cleanup() {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    },
  }
}

function renderMimeLines(part: DumpedMimePart, indent = '  '): string[] {
  const lines: string[] = []
  const disp = part.disposition ? `, disposition=${part.disposition}` : ''
  lines.push(`${indent}[${part.section}] ${part.contentType} (${part.transferEncoding}, ${part.size} bytes${disp})`)
  if (part.bodyText !== undefined) {
    for (const textLine of part.bodyText.replace(/\r\n/g, '\n').split('\n')) {
      lines.push(`${indent}  | ${textLine}`)
    }
  }
  for (const child of part.children) lines.push(...renderMimeLines(child, `${indent}  `))
  if (part.message) lines.push(...renderMimeLines(part.message, `${indent}  `))
  return lines
}

/** Formats a test run report as human-readable text. */
export function formatTestReport(report: TestRunReport): string {
  const lines: string[] = []
  const pluginLabel = report.plugins.length > 0 ? report.plugins.join(', ') : '(none)'
  lines.push(`Haraka plugin test: ${pluginLabel}`)
  lines.push(
    `Connection: ip=${report.connection.ip} ${report.connection.verb}=${report.connection.helo} relaying=${report.connection.relaying}`,
  )
  lines.push(`Envelope:   from=<${report.envelope.from}> to=${report.envelope.to.map((r) => `<${r}>`).join(', ')}`)
  lines.push('')

  for (const phase of report.phases) {
    const cmd = phase.command ? ` (${phase.command})` : ''
    const replySummary = phase.replyLines[0] ?? ''
    lines.push(`[${phase.phase}]${cmd} -> ${phase.replyCode} ${replySummary}`.trimEnd())
    for (const h of phase.hooks) {
      lines.push(`  hook ${h.hook}: ${h.plugin} (${h.durationMs.toFixed(2)}ms)`)
    }
    for (const d of phase.decisions) {
      const rule = d.rule ? ` rule=${d.rule}` : ''
      const skipped = d.skipped ? ' [skipped via --skip-deny]' : ''
      const reply = d.replyCode ? ` -> ${d.replyCode} ${d.replyText ?? ''}` : ''
      lines.push(`  decision ${d.hook}: ${d.plugin} (${d.reason}${rule})${reply}${skipped}`)
    }
    for (const e of phase.errors) {
      lines.push(`  error ${e.hook}: ${e.plugin}: ${e.message}`)
    }
  }

  const sessResults = Object.entries(report.results.session)
  const txnResults = Object.entries(report.results.transaction)
  if (sessResults.length > 0 || txnResults.length > 0) {
    lines.push('')
    lines.push('Results:')
    for (const [plugin, data] of sessResults) lines.push(`  session.${plugin}: ${JSON.stringify(data)}`)
    for (const [plugin, data] of txnResults) lines.push(`  txn.${plugin}: ${JSON.stringify(data)}`)
  }

  const sessNotes = Object.entries(report.notes.session)
  const txnNotes = Object.entries(report.notes.transaction)
  if (sessNotes.length > 0 || txnNotes.length > 0) {
    lines.push('')
    lines.push('Notes:')
    for (const [k, v] of sessNotes) lines.push(`  session.${k}: ${JSON.stringify(v)}`)
    for (const [k, v] of txnNotes) lines.push(`  txn.${k}: ${JSON.stringify(v)}`)
  }

  if (report.mime) {
    lines.push('')
    lines.push('MIME structure:')
    lines.push(...renderMimeLines(report.mime))
  }

  if (report.stream !== undefined) {
    lines.push('')
    lines.push('STREAM:')
    lines.push(report.stream.replace(/\r\n/g, '\n').trimEnd())
  }

  lines.push('')
  lines.push(`Result: ${report.outcome.toUpperCase()}`)
  return `${lines.join('\n')}\n`
}

/**
 * Runs the selected plugin(s) against an in-process simulated SMTP transaction via `createServer` + `server.inject`.
 */
export async function runPluginTest(
  opts: TestPluginOptions,
  io: TestCliIo,
): Promise<{ readonly code: number; readonly report?: TestRunReport }> {
  const ip = opts.ip ?? '127.0.0.1'
  const verb: 'HELO' | 'EHLO' = opts.ehlo ? 'EHLO' : opts.helo ? 'HELO' : 'EHLO'
  const helo = opts.ehlo ?? opts.helo ?? 'test.example.com'
  const envfrom = opts.envfrom ?? 'test@example.com'
  const envrcpt = opts.envrcpt && opts.envrcpt.length > 0 ? opts.envrcpt : ['test@example.com']
  const setRelay = opts.setRelay === true
  const skipDeny = opts.skipDeny === true

  let messageBytes: Buffer
  if (opts.message === '-') {
    messageBytes = io.stdin ? await io.stdin() : await readStream(process.stdin)
  } else if (opts.message !== undefined) {
    try {
      messageBytes = fs.readFileSync(opts.message)
    } catch (err) {
      io.err(`error: unable to read message file '${opts.message}': ${(err as Error).message}\n`)
      return { code: 1 }
    }
  } else {
    messageBytes = defaultMessage(envfrom, envrcpt)
  }

  const overlay = prepareOverlay(opts.configDir, opts.plugins, opts.skipPlugins ?? [])
  const prevHaraka = process.env.HARAKA
  const prevTestRoot = process.env.HARAKA_TEST_ROOT
  process.env.HARAKA = overlay.tmpRoot
  process.env.HARAKA_TEST_ROOT = overlay.tmpRoot

  let capturedSession: Session | null = null
  let capturedTxn: Transaction<MimeBody> | null = null
  const phases: PhaseTrace[] = []
  let activePhase: PhaseTrace | null = null
  const decisionKeys = new Map<string, DecisionTrace>()

  const onHook = (msg: unknown) => {
    const m = msg as { hook: string; plugin: string; durationMs: number; async: boolean }
    if (!activePhase || INTERNAL_PLUGINS.has(m.plugin)) return
    activePhase.hooks.push({ hook: m.hook, plugin: m.plugin, durationMs: m.durationMs, async: m.async })
  }
  const onDecision = (msg: unknown) => {
    const m = msg as { decidedBy: DecidedBy; reply?: Reply }
    if (!activePhase || INTERNAL_PLUGINS.has(m.decidedBy.plugin)) return
    const key = `${m.decidedBy.plugin}:${m.decidedBy.hook}:${m.decidedBy.at}`
    const existing = decisionKeys.get(key)
    if (existing) {
      if (m.reply) {
        const updated: DecisionTrace = {
          ...existing,
          replyCode: m.reply.code,
          replyText: m.reply.lines.join(' '),
        }
        const idx = activePhase.decisions.indexOf(existing)
        if (idx >= 0) activePhase.decisions[idx] = updated
        decisionKeys.set(key, updated)
      }
      return
    }
    const entry: DecisionTrace = {
      plugin: m.decidedBy.plugin,
      hook: m.decidedBy.hook,
      reason: m.decidedBy.reason,
      ...(m.decidedBy.rule ? { rule: m.decidedBy.rule } : {}),
      ...(m.decidedBy.findings ? { findings: m.decidedBy.findings } : {}),
      ...(m.reply ? { replyCode: m.reply.code, replyText: m.reply.lines.join(' ') } : {}),
    }
    activePhase.decisions.push(entry)
    decisionKeys.set(key, entry)
  }
  const onPluginError = (msg: unknown) => {
    const m = msg as { hook: string; plugin: string; error: unknown }
    if (!activePhase || INTERNAL_PLUGINS.has(m.plugin)) return
    const message = m.error instanceof Error ? m.error.message : String(m.error)
    activePhase.errors.push({ hook: m.hook, plugin: m.plugin, message })
  }

  const beforePlugin = definePlugin({
    name: BEFORE_PLUGIN,
    hooks: {
      connect_init(ctx) {
        capturedSession = ctx.session
        if (setRelay) ctx.session.setRelaying(true)
      },
      mail(ctx) {
        capturedTxn = ctx.txn
      },
      ...(skipDeny
        ? {
            deny(_ctx, denied) {
              if (activePhase && !INTERNAL_PLUGINS.has(denied.decidedBy.plugin)) {
                activePhase.decisions.push({
                  plugin: denied.decidedBy.plugin,
                  hook: denied.decidedBy.hook,
                  reason: denied.decidedBy.reason,
                  ...(denied.decidedBy.rule ? { rule: denied.decidedBy.rule } : {}),
                  ...(denied.decidedBy.findings ? { findings: denied.decidedBy.findings } : {}),
                  skipped: true,
                })
              }
              return { action: 'accept' }
            },
          }
        : {}),
    },
  })

  const afterPlugin = definePlugin({
    name: AFTER_PLUGIN,
    hooks: {
      rcpt() {
        return { action: 'accept' }
      },
      queue() {
        return { id: 'test', text: 'Message accepted (test mode)' }
      },
      queue_outbound() {
        return { id: 'test', text: 'Message accepted (test mode)' }
      },
    },
  })

  diagnostics_channel.subscribe('haraka:hook', onHook)
  diagnostics_channel.subscribe('haraka:decision', onDecision)
  diagnostics_channel.subscribe('haraka:plugin:error', onPluginError)

  let server: Awaited<ReturnType<typeof createServer>> | null = null
  try {
    server = await createServer({
      config: { dir: overlay.tmpConfig, watch: false },
      plugins: [beforePlugin, afterPlugin],
      log: { sinks: [], level: 'emerg' },
    })

    const conn = server.inject(overlay.listener, { ip, port: 2525 })
    const runStep = async (
      phase: string,
      command: string | undefined,
      send?: () => void,
    ): Promise<{ code: number; lines: string[] }> => {
      const trace: PhaseTrace = {
        phase,
        ...(command ? { command } : {}),
        replyCode: 0,
        replyLines: [],
        hooks: [],
        decisions: [],
        errors: [],
      }
      activePhase = trace
      if (send) send()
      const reply = parseSmtpReply(await conn.read())
      const completed: PhaseTrace = { ...trace, replyCode: reply.code, replyLines: reply.lines }
      phases.push(completed)
      activePhase = null
      return reply
    }

    let outcome: 'accepted' | 'rejected' | 'tempfailed' = 'accepted'
    const classify = (code: number): 'rejected' | 'tempfailed' =>
      code >= 400 && code < 500 ? 'tempfailed' : 'rejected'

    const banner = await runStep('connect', undefined)
    let disconnected = banner.code === 421 || banner.code === 0
    if (banner.code >= 400) {
      outcome = classify(banner.code)
    } else {
      const helloReply = await runStep(verb.toLowerCase(), `${verb} ${helo}`, () => {
        conn.write(`${verb} ${helo}\r\n`)
      })
      if (helloReply.code >= 400) {
        outcome = classify(helloReply.code)
        disconnected = helloReply.code === 421
      } else {
        const mailReply = await runStep('mail', `MAIL FROM:<${envfrom}>`, () => {
          conn.write(`MAIL FROM:<${envfrom}>\r\n`)
        })
        if (mailReply.code >= 400) {
          outcome = classify(mailReply.code)
          disconnected = mailReply.code === 421
        } else {
          let acceptedRcpts = 0
          let lastRefusalCode = 0
          for (const rcpt of envrcpt) {
            const rcptReply = await runStep('rcpt', `RCPT TO:<${rcpt}>`, () => {
              conn.write(`RCPT TO:<${rcpt}>\r\n`)
            })
            if (rcptReply.code >= 200 && rcptReply.code < 300) acceptedRcpts++
            else {
              lastRefusalCode = rcptReply.code
              if (rcptReply.code === 421) {
                disconnected = true
                break
              }
            }
          }
          if (acceptedRcpts === 0) {
            outcome = classify(lastRefusalCode)
          } else if (!disconnected) {
            const dataReply = await runStep('data', 'DATA', () => {
              conn.write('DATA\r\n')
            })
            if (dataReply.code !== 354) {
              outcome = classify(dataReply.code)
              disconnected = dataReply.code === 421
            } else {
              const postReply = await runStep('data_post/queue', '<message bytes>', () => {
                conn.write(encodeSmtpData(messageBytes))
              })
              if (postReply.code >= 400) {
                outcome = classify(postReply.code)
                disconnected = postReply.code === 421
              }
            }
          }
        }
      }
    }

    if (!disconnected) {
      await runStep('quit', 'QUIT', () => {
        conn.write('QUIT\r\n')
      })
    }
    await conn.end()

    const session = capturedSession as Session | null
    const txn = capturedTxn as Transaction<MimeBody> | null
    let mime: DumpedMimePart | undefined
    if (opts.dumpMime && txn?.body) {
      const tree = await txn.body.mime()
      mime = await dumpMimePart(tree, tree.root)
    }
    const stream = opts.dumpStream && txn?.body ? Buffer.from(await txn.body.bytes()).toString('utf8') : undefined

    const report: TestRunReport = {
      outcome,
      plugins: overlay.testedPlugins,
      connection: {
        ip,
        verb,
        helo,
        relaying: session?.relaying ?? setRelay,
      },
      envelope: { from: envfrom, to: [...envrcpt] },
      phases,
      results: {
        session: extractResults(session?.results),
        transaction: extractResults(txn?.results),
      },
      notes: {
        session: extractNotes(session?.notes.legacy, true),
        transaction: extractNotes(txn?.notes.legacy, false),
      },
      ...(mime ? { mime } : {}),
      ...(stream !== undefined ? { stream } : {}),
    }

    if (opts.format === 'json') io.out(`${JSON.stringify(report, null, 2)}\n`)
    else io.out(formatTestReport(report))
    return { code: 0, report }
  } catch (err) {
    io.err(`error: ${(err as Error).message}\n`)
    return { code: 1 }
  } finally {
    diagnostics_channel.unsubscribe('haraka:hook', onHook)
    diagnostics_channel.unsubscribe('haraka:decision', onDecision)
    diagnostics_channel.unsubscribe('haraka:plugin:error', onPluginError)
    await server?.close()
    overlay.cleanup()
    if (prevHaraka === undefined) delete process.env.HARAKA
    else process.env.HARAKA = prevHaraka
    if (prevTestRoot === undefined) delete process.env.HARAKA_TEST_ROOT
    else process.env.HARAKA_TEST_ROOT = prevTestRoot
  }
}

/** CLI entry for `haraka -t <plugin>` / `--test <plugin>`. */
export async function runTestCli(argv: readonly string[], io: TestCliIo): Promise<number> {
  let values: {
    test?: string[]
    config?: string
    configs?: string
    ip?: string
    helo?: string
    ehlo?: string
    envfrom?: string
    envrcpt?: string[]
    message?: string
    'set-relay'?: boolean
    'skip-deny'?: boolean
    'skip-plugins'?: string[]
    'dump-mime'?: boolean
    'dump-stream'?: boolean
    showformat?: string
    json?: boolean
  }
  if (wantsHelp(argv)) {
    io.out(`${usageFor(io, TEST_USAGE)}\n`)
    return 0
  }
  try {
    const parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        test: { type: 'string', short: 't', multiple: true },
        config: { type: 'string', short: 'c' },
        configs: { type: 'string' },
        ip: { type: 'string' },
        helo: { type: 'string' },
        ehlo: { type: 'string' },
        envfrom: { type: 'string' },
        envrcpt: { type: 'string', multiple: true },
        message: { type: 'string' },
        'set-relay': { type: 'boolean', default: false },
        'skip-deny': { type: 'boolean', default: false },
        'skip-plugins': { type: 'string', multiple: true },
        'dump-mime': { type: 'boolean', default: false },
        'dump-stream': { type: 'boolean', default: false },
        showformat: { type: 'string' },
        json: { type: 'boolean', default: false },
      },
    })
    values = parsed.values
  } catch (err) {
    io.err(`error: ${(err as Error).message}\n${usageFor(io, TEST_USAGE)}\n`)
    return 2
  }
  const plugins = splitList(values.test)
  if (plugins.length === 0) {
    io.err(`error: -t / --test requires a plugin name (or 'all')\n${usageFor(io, TEST_USAGE)}\n`)
    return 2
  }
  const rawFormat = values.json ? 'json' : (values.showformat ?? 'text').toLowerCase()
  if (rawFormat !== 'text' && rawFormat !== 'json') {
    io.err(`error: --showformat must be 'text' or 'json', got '${rawFormat}'\n`)
    return 2
  }
  const res = await runPluginTest(
    {
      plugins,
      configDir: values.configs ?? values.config ?? '.',
      ...(values.ip === undefined ? {} : { ip: values.ip }),
      ...(values.helo === undefined ? {} : { helo: values.helo }),
      ...(values.ehlo === undefined ? {} : { ehlo: values.ehlo }),
      ...(values.envfrom === undefined ? {} : { envfrom: values.envfrom }),
      envrcpt: splitList(values.envrcpt),
      ...(values.message === undefined ? {} : { message: values.message }),
      setRelay: values['set-relay'] === true,
      skipDeny: values['skip-deny'] === true,
      skipPlugins: splitList(values['skip-plugins']),
      dumpMime: values['dump-mime'] === true,
      dumpStream: values['dump-stream'] === true,
      format: rawFormat,
    },
    io,
  )
  return res.code
}
