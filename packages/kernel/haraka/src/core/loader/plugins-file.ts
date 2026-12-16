import type { OnError } from '../error-policy.ts'
import { HarakaError } from '../errors.ts'
import type { PluginName } from '../ids.ts'
import type { PluginBinding, PluginsFile, ScopeKind, ScopeRef } from '../scope.ts'

const SECTION = /^\[\s*([a-z]+)(?::\s*([^\]\s]+))?\s*\]$/
const SCOPES = new Set<ScopeKind>(['server', 'listener', 'tenant', 'domain', 'sender', 'account'])
const ON_ERROR = new Set<OnError>(['tempfail', 'continue'])

function invalid(line: number, message: string): HarakaError {
  return new HarakaError('PLUGINS_FILE_INVALID', `config/plugins line ${line}: ${message}`)
}

/**
 * `config/plugins` (00 §4.3, §5.1): one plugin per line, in run order, with optional inline `key=value` args. Lines
 * before any section, and the `[server]` section, are server-wide, which is v3's whole file. `[listener:name]`,
 * `[tenant:id]`, `[domain:domain]` and `[account:id]` bind the plugins below them to that scope (`scopeProblem` says
 * which hooks a scope reaches).
 * `on_error` and `timeout_ms` are binding settings; other args reach the plugin. `legacy` is decided by the loader.
 */
export function parsePluginsFile(text: string): PluginsFile {
  const bindings: PluginBinding[] = []
  let scope: ScopeRef = { kind: 'server', name: '*' }
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/[#;].*$/, '').trim()
    if (line === '') continue
    const head = SECTION.exec(line)
    if (head) {
      const kind = head[1] as ScopeKind
      if (!SCOPES.has(kind)) throw invalid(i + 1, `unknown section [${head[1]}]`)
      if (kind === 'server') {
        scope = { kind, name: '*' }
        continue
      }
      if (head[2] === undefined) throw invalid(i + 1, `[${kind}:…] needs a name`)
      // nothing resolves a sender scope yet (00 §9.6): its plugins would never run
      if (kind === 'sender') throw invalid(i + 1, `[sender:${head[2]}] sections are not supported yet`)
      scope = { kind, name: kind === 'domain' ? head[2].toLowerCase() : head[2] }
      continue
    }
    if (line.startsWith('[')) throw invalid(i + 1, `bad section ${line}`)
    const [name = '', ...pairs] = line.split(/\s+/)
    const args: Record<string, string> = {}
    for (const pair of pairs) {
      const eq = pair.indexOf('=')
      if (eq <= 0) throw invalid(i + 1, `expected key=value, got '${pair}'`)
      args[pair.slice(0, eq)] = pair.slice(eq + 1)
    }
    const { on_error, timeout_ms, ...rest } = args
    if (on_error !== undefined && !ON_ERROR.has(on_error as OnError)) {
      throw invalid(i + 1, `on_error must be tempfail or continue`)
    }
    if (timeout_ms !== undefined && !/^\d+$/.test(timeout_ms)) throw invalid(i + 1, 'timeout_ms must be a whole number')
    bindings.push({
      plugin: name as PluginName,
      scope,
      args: rest,
      position: bindings.length,
      legacy: false,
      ...(on_error === undefined ? {} : { on_error: on_error as OnError }),
      ...(timeout_ms === undefined ? {} : { timeout_ms: Number(timeout_ms) }),
    })
  }
  return { bindings }
}
