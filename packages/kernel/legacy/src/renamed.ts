import type { PluginBinding, PluginsFile } from '@haraka/core'

/**
 * plugins.js `plugins.deprecated` (v3.4.2): old config/plugins names v3 loaded under their new plugin. v4 differs in one
 * place: `dkim_sign` is a native v4 plugin, so it keeps its name (v3 sent it to `dkim`, which signed and verified).
 */
export const v3Renamed: Readonly<Record<string, string>> = {
  'auth/auth_ldap': 'auth-ldap',
  backscatterer: 'dns-list',
  'connect.asn': 'asn',
  'connect.fcrdns': 'fcrdns',
  'connect.geoip': 'geoip',
  'connect.p0f': 'p0f',
  'connect.rdns_access': 'access',
  'data.nomsgid': 'headers',
  'data.noreceived': 'headers',
  'data.rfc5322_header_checks': 'headers',
  'data.headers': 'headers',
  dkim_verify: 'dkim',
  'data.uribl': 'uribl',
  dnsbl: 'dns-list',
  dnswl: 'dns-list',
  'log.syslog': 'syslog',
  'mail_from.access': 'access',
  'mail_from.blocklist': 'access',
  'mail_from.nobounces': 'bounce',
  max_unrecognized_commands: 'limit',
  rate_limit: 'limit',
  'rcpt_to.access': 'access',
  'rcpt_to.blocklist': 'access',
  'rcpt_to.ldap': 'rcpt-ldap',
  'rcpt_to.max_count': 'limit',
  'rcpt_to.qmail_deliverable': 'qmail-deliverable',
  'rdns.regexp': 'access',
  relay_acl: 'relay',
  relay_all: 'relay',
  relay_force_routing: 'relay',
}

/**
 * Loads each renamed plugin under its new name, as v3 did, with v3's notice; a name the install has its own plugin for
 * (`own`) keeps it. Several old names that point at one plugin in one scope load it once, at the first one's place.
 */
export function renameV3Plugins(
  file: PluginsFile,
  notice: (text: string) => void,
  own: (name: string) => boolean = () => false,
): PluginsFile {
  const seen = new Set<string>()
  const bindings: PluginBinding[] = []
  for (const b of file.bindings) {
    const bare = b.plugin.startsWith('haraka-plugin-') ? b.plugin.slice(14) : b.plugin
    const renamed = own(bare) ? undefined : v3Renamed[bare]
    if (renamed !== undefined) notice(`${bare} has been replaced by '${renamed}'. Please update config/plugins`)
    const plugin = (renamed ?? b.plugin) as PluginBinding['plugin']
    const key = `${b.scope.kind}:${b.scope.name}:${plugin}`
    if (renamed !== undefined && seen.has(key)) continue
    seen.add(key)
    bindings.push({ ...b, plugin, position: bindings.length })
  }
  return { bindings }
}
