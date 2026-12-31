import fs from 'node:fs'
import path from 'node:path'
import { cliPage } from './cli.ts'
import { configPage } from './config.ts'
import { hooksPage } from './hooks.ts'
import { localesPageRendered } from './locales.ts'
import { GENERATED } from './markdown.ts'
import { objectsPage } from './objects.ts'
import { pluginsJson, pluginsPage } from './plugins.ts'

const INDEX = `# Generated reference

${GENERATED('tools/docs-gen/')}

- [Config](config.md): every config file and key, with types and defaults.
- [CLI](cli.md): the \`haraka\` commands and their options.
- [Hooks](hooks.md): every hook, its arguments and returns, for native and v3 plugins.
- [Objects](objects.md): the objects a native plugin handler touches (\`ctx\`, session, transaction, headers, results, notes), with their v3 spellings.
- [Plugins](plugins.md): the built-in plugins and the packages; [plugins.json](plugins.json) is the same as data.
- [Locales](locales.md): the languages, how one is chosen, and every message namespace with its review status.
`

/**
 * Writes the generated reference pages into docs/reference/generated/: `npm run docs:gen`.
 * test/docs-gen.test.ts fails when a committed page is stale.
 */
export const PAGES: Readonly<Record<string, () => Promise<string>>> = {
  'README.md': async () => INDEX,
  'cli.md': cliPage,
  'config.md': configPage,
  'hooks.md': hooksPage,
  'locales.md': localesPageRendered,
  'objects.md': objectsPage,
  'plugins.md': pluginsPage,
  'plugins.json': pluginsJson,
}

export const OUT = path.resolve(import.meta.dirname, '../../docs/reference/generated')

export async function main(dir: string): Promise<number> {
  fs.mkdirSync(dir, { recursive: true })
  for (const [file, render] of Object.entries(PAGES)) fs.writeFileSync(path.join(dir, file), await render())
  return 0
}

if (import.meta.main) process.exitCode = await main(OUT)
