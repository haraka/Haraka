import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { AuthClient } from '../../src/webmail/auth.ts'
import type { RuntimeConfig } from '../../src/webmail/runtime-config.ts'
import { JmapClient } from '../../src/webmail/jmap/client.ts'
import { noticeUrl } from '../../src/webmail/push.ts'
import { returnTo } from '../../src/webmail/return-to.ts'
import { MailModel } from '../../src/webmail/state/mail.ts'
import { App } from './app.tsx'
import './catalogs.ts'
import { appLocale } from './i18n.tsx'
import { appBadge } from './app-badge.ts'
import { boot as bootText } from './boot.i18n.ts'
import { tabBadge } from './browser-tab.ts'
import { Login } from './login.tsx'
import { onReturn, pageVisible } from './page-return.ts'
import { applyAppearance } from './appearance.ts'
import { UpdateNotice } from './update-notice.tsx'
import { xhrFetch } from './xhr-upload.ts'
import './styles.css'

function Root({
  config,
  auth,
  signedIn,
  target,
}: {
  config: RuntimeConfig
  auth: AuthClient
  signedIn: boolean
  /** A same-origin path to open once signed in (`?return=`), else null. */
  target: string | null
}) {
  const [model, setModel] = useState<MailModel | null>(() => (signedIn ? newModel() : null))
  function newModel(): MailModel {
    const client = new JmapClient({
      sessionUrl: config.sessionUrl,
      headers: auth.headers,
      progressFetch: xhrFetch,
      onUnauthenticated: () => setModel(null),
    })
    return new MailModel(client, { visible: pageVisible })
  }
  // a session that ended while the page was closed leaves the badge of the last one
  useEffect(() => {
    if (model === null) appBadge.signedOut()
  }, [model])
  return (
    <>
      {model === null ? (
        <Login
          auth={auth}
          title={config.title}
          onDone={() => (target === null ? setModel(newModel()) : location.assign(target))}
        />
      ) : (
        <App
          key={String(auth.current?.username)}
          model={model}
          auth={auth}
          config={config}
          onSignOut={() => {
            auth.logout().finally(() => setModel(null))
          }}
        />
      )}
      <UpdateNotice />
    </>
  )
}

/** A start request unanswered this long is retried: Safari can resume a page holding a dead connection. */
const START_TIMEOUT = 15_000

let attempt = new AbortController()

async function boot(): Promise<void> {
  attempt.abort()
  const ac = new AbortController()
  attempt = ac
  const retry = setTimeout(boot, START_TIMEOUT)
  const root = document.getElementById('app') as HTMLElement
  try {
    const res = await fetch('./config.json', { credentials: 'same-origin', signal: ac.signal })
    const config = (await res.json()) as RuntimeConfig
    // the language loads beside the config and the session; nothing renders before it is ready, so no English flashes
    await language
    tabBadge.site(config.title)
    const auth = new AuthClient(config.authUrl, { mode: config.auth, sessionUrl: config.sessionUrl })
    const session = await auth.session(ac.signal)
    stopRetrying()
    const target = returnTo(new URLSearchParams(location.search).get('return'))
    // already signed in: straight on to where the link meant to go
    if (session !== null && target !== null) {
      location.assign(target)
      return
    }
    root.textContent = ''
    render(<Root config={config} auth={auth} signedIn={session !== null} target={target} />, root)
  } catch (err) {
    // the language may still be loading when the start fails; a language that cannot load shows English
    await language.catch(() => undefined)
    if (!ac.signal.aborted) root.textContent = bootText.t('failed', { message: (err as Error).message })
  } finally {
    clearTimeout(retry)
  }
}

const language = appLocale.start()
void language.then(
  () => {
    const placeholder = document.querySelector('.boot')
    if (placeholder !== null) placeholder.textContent = bootText.t('loading')
  },
  () => undefined,
)
const stopRetrying = onReturn(() => void boot())

if ('serviceWorker' in navigator) {
  const registered = navigator.serviceWorker.register('./sw.js', { type: 'module' }).catch(() => null)
  // iOS resumes a home-screen web app without a navigation, which is when browsers look for a new service worker
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void registered.then((r) => r?.update().catch(() => {}))
  })
  // a tapped notification (openNotice); a hash change routes without a reload
  navigator.serviceWorker.addEventListener('message', (e) => {
    const url = noticeUrl(e.data, new URL('./', location.href).href)
    if (url !== null) location.assign(url)
  })
}

applyAppearance()
boot()
