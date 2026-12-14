import { suitePluginMissing } from '../suite-names.ts'
import { bundledPluginsDir, harakaPackageDir } from './plugin.ts'

/**
 * The plugins in v3's Plugin Registry (Plugins.md of Haraka 3.5.4) published as `haraka-plugin-<name>` that haraka
 * neither installs as an optional dependency nor has built in.
 */
const V3_NPM_PLUGINS: ReadonlySet<string> = new Set([
  'accounting-files',
  'auth-enc-file',
  'auth-imap',
  'auth-ldap',
  'avg',
  'batv',
  'dovecot',
  'elasticsearch',
  'esets',
  'graph',
  'ldap',
  'log-reader',
  'mailauth',
  'mailkite',
  'mongodb',
  'opendkim',
  'p0f',
  'queue-kafka',
  'queue-rabbitmq',
  'rcpt-ldap',
  'rcpt-postgresql',
  'recipient-routes',
  'redis',
  'syslog',
  'vmta',
  'watch',
  'wildduck',
])

/** v3 bundled plugins v4 does not ship, with the reason and what to use instead. */
const NOT_IN_V4: ReadonlyMap<string, string> = new Map([
  [
    'queue/smtp_bridge',
    "it would store each client's password with the queued mail; use auth/auth_bridge or auth/auth_proxy with queue/smtp_forward",
  ],
])

/** `ResolveOptions.notFound`: a suite plugin names haraka-suite, a v3 npm plugin the package to install. */
export const pluginMissing = (name: string, standard: string): string | undefined => {
  const dropped = NOT_IN_V4.get(name)
  if (dropped !== undefined) return `plugin ${name} is not supported in v4: ${dropped}`
  return (
    suitePluginMissing(name) ??
    (V3_NPM_PLUGINS.has(name)
      ? `${standard}: run npm install haraka-plugin-${name} in the install directory`
      : undefined)
  )
}

/** Where v3 looked after the install's own plugins, as `ResolveOptions`: its core plugins and the npm ones it installed. */
export const v3Fallbacks = {
  fallbackDirs: [bundledPluginsDir],
  fallbackPackages: harakaPackageDir,
  notFound: pluginMissing,
} as const
