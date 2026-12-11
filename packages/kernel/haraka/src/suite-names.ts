// haraka names what only haraka-suite provides, so a config or command that needs the suite says so; the suite's
// extension is typed against these names
const suitePlugins = ['junk_classify', 'imip', 'rspamd_learn'] as const
const suiteCommands = ['auth', 'quickstart', 'mcp', 'blob', 'store'] as const
export type SuitePlugin = (typeof suitePlugins)[number]
export type SuiteCommand = (typeof suiteCommands)[number]
// with the names of the packages the suite's protocol and web services were published as, which config/services keeps
export const SUITE_SERVICES: ReadonlySet<string> = new Set([
  'store',
  'deliver',
  'lists',
  'bulk-events',
  'bulk-inject',
  '@haraka/imap',
  '@haraka/pop3',
  '@haraka/jmap',
  '@haraka/managesieve',
  '@haraka/mcp',
  '@haraka/dav',
  '@haraka/auth',
  '@haraka/onboard',
  '@haraka/onboard/dkim',
  '@haraka/autoconfig',
  '@haraka/webmail',
  '@haraka/admin-ui',
])
export const SUITE_PLUGINS: ReadonlySet<string> = new Set(suitePlugins)
export const SUITE_COMMANDS: ReadonlySet<string> = new Set(suiteCommands)
/** src/cli.ts is the MTA's main: only the `haraka` bin (src/bin.ts) hands over to an installed haraka-suite. */
export const SUITE_HINT = 'install haraka-suite and run the haraka command (npx haraka), not src/cli.ts'

/** `ResolveOptions.notFound`: the install's own plugin of a suite plugin's name still wins. */
export const suitePluginMissing = (name: string): string | undefined =>
  SUITE_PLUGINS.has(name) ? `config/plugins names ${name}, a haraka-suite plugin: ${SUITE_HINT}` : undefined
