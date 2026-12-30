// haraka names what only haraka-suite provides, so a config or command that needs the suite says so; the suite's
// extension is typed against these names
const suitePlugins = ['junk_classify', 'imip', 'rspamd_learn'] as const
const suiteCommands = [
  'auth',
  'roles',
  'masked',
  'dmarc',
  'quickstart',
  'mcp',
  'blob',
  'store',
  'backup',
  'restore',
] as const
export type SuitePlugin = (typeof suitePlugins)[number]
export type SuiteCommand = (typeof suiteCommands)[number]
export const SUITE_SERVICES: ReadonlySet<string> = new Set([
  'store',
  'deliver',
  'lists',
  'bulk-events',
  'bulk-inject',
  'imap',
  'pop3',
  'jmap',
  'managesieve',
  'mcp',
  'dav',
  'auth',
  'onboard',
  'dkim-keys',
  'autoconfig',
  'webmail',
  'admin-ui',
])
/** The names of services whose packages were published on their own before 4.0, and each one's name now. */
export const RENAMED_SERVICES: ReadonlyMap<string, string> = new Map([
  ['@haraka/imap', 'imap'],
  ['@haraka/pop3', 'pop3'],
  ['@haraka/jmap', 'jmap'],
  ['@haraka/managesieve', 'managesieve'],
  ['@haraka/mcp', 'mcp'],
  ['@haraka/dav', 'dav'],
  ['@haraka/auth', 'auth'],
  ['@haraka/onboard', 'onboard'],
  ['@haraka/onboard/dkim', 'dkim-keys'],
  ['@haraka/autoconfig', 'autoconfig'],
  ['@haraka/webmail', 'webmail'],
  ['@haraka/admin-ui', 'admin-ui'],
  ['@haraka/otel', 'otel'],
])
export const SUITE_PLUGINS: ReadonlySet<string> = new Set(suitePlugins)
export const SUITE_COMMANDS: ReadonlySet<string> = new Set(suiteCommands)
/** src/cli.ts is the MTA's main: only the `haraka` bin (src/bin.ts) hands over to an installed haraka-suite. */
export const SUITE_HINT = 'install haraka-suite and run the haraka command (npx haraka), not src/cli.ts'

/** `ResolveOptions.notFound`: the install's own plugin of a suite plugin's name still wins. */
export const suitePluginMissing = (name: string): string | undefined =>
  SUITE_PLUGINS.has(name) ? `config/plugins names ${name}, a haraka-suite plugin: ${SUITE_HINT}` : undefined
