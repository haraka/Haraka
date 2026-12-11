import { render } from 'preact'
import type { RuntimeConfig } from '../../src/admin-ui/runtime-config.ts'
import { AdminSession } from '../../src/admin-ui/session.ts'
import { Root } from './app.tsx'
import { applyTheme } from './theme.ts'
import './styles.css'

async function boot(): Promise<void> {
  applyTheme()
  const root = document.getElementById('app') as HTMLElement
  try {
    const config = (await (await fetch('./config.json', { credentials: 'same-origin' })).json()) as RuntimeConfig
    document.title = config.title
    const session = new AdminSession(config)
    await session.boot()
    root.textContent = ''
    render(<Root session={session} title={config.title} webmailUrl={config.webmailUrl} />, root)
  } catch (err) {
    root.textContent = `The admin UI could not start: ${(err as Error).message}`
  }
}

boot()
