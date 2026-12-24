import { render } from 'preact'
import type { RuntimeConfig } from '../../src/admin-ui/runtime-config.ts'
import { AdminSession } from '../../src/admin-ui/session.ts'
import { Root } from './app.tsx'
import './catalogs.ts'
import { adminCore } from './core.i18n.ts'
import { appLocale } from './i18n.tsx'
import { applyTheme } from './theme.ts'
import './styles.css'

async function boot(): Promise<void> {
  applyTheme()
  const root = document.getElementById('app') as HTMLElement
  try {
    // the language loads beside the config; nothing renders before it is ready, so no English flashes
    const language = appLocale.start()
    const config = (await (await fetch('./config.json', { credentials: 'same-origin' })).json()) as RuntimeConfig
    document.title = config.title
    const session = new AdminSession(config, undefined, appLocale)
    await language
    await session.boot()
    root.textContent = ''
    render(<Root session={session} title={config.title} webmailUrl={config.webmailUrl} />, root)
  } catch (err) {
    root.textContent = adminCore.t('boot.failed', { message: (err as Error).message })
  }
}

boot()
