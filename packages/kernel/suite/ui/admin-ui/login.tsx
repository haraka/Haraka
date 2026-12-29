import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks'
import type { AdminSession } from '../../src/admin-ui/session.ts'
import { totpCode } from '../../src/admin-ui/validate.ts'
import { adminCore } from './core.i18n.ts'
import { formValues, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { getPasskey, passkeysSupported } from './passkey.ts'
import { ErrorText } from './widgets.tsx'

export function Login({ session, title }: { session: AdminSession; title: string }): JSX.Element {
  const t = useT(adminCore)
  const busy = useStore(session.store, (s) => s.busy)
  const error = useStore(session.store, (s) => s.error)
  const username = useRef<HTMLInputElement>(null)
  // Not the `autofocus` attribute: WebKit applies it at its next rendering update, which pulls the focus back from a
  // field the person has already moved to.
  useLayoutEffect(() => username.current?.focus(), [])
  const submit = (e: Event): void => {
    const f = formValues(e)
    void session.signIn((f.username ?? '').trim(), f.password ?? '', f.remember !== undefined)
  }
  return (
    <main class="login">
      <form class="login-card" onSubmit={submit}>
        <div class="login-brand">
          <img class="brand-mark" src="./favicon.svg" alt="" width={36} height={36} />
          <div>
            <h1>{title}</h1>
            <p class="login-sub">{t('login.subtitle')}</p>
          </div>
        </div>
        <label>
          {t('login.username')}
          <input ref={username} name="username" type="text" autocomplete="username" required />
        </label>
        <label>
          {t('field.password')}
          <input name="password" type="password" autocomplete="current-password" required />
        </label>
        <label class="check login-remember">
          <input name="remember" type="checkbox" checked />
          {t('login.remember')}
        </label>
        <ErrorText error={error} />
        <button class="primary lg" type="submit" disabled={busy}>
          {busy ? t('login.busy') : t('login.submit')}
        </button>
        {passkeysSupported() ? (
          <>
            <div class="login-divider" aria-hidden="true">
              <span>{t('login.or')}</span>
            </div>
            <button
              type="button"
              class="lg"
              disabled={busy}
              onClick={(e) => {
                const form = (e.currentTarget as HTMLButtonElement).form as HTMLFormElement
                const data = new FormData(form)
                const username = String(data.get('username') ?? '').trim()
                void session.signInWithPasskey(username, getPasskey, data.get('remember') !== null)
              }}
            >
              <Icon name="key" />
              <span>{t('login.passkey')}</span>
            </button>
          </>
        ) : null}
      </form>
    </main>
  )
}

export function TotpStep({ session, title }: { session: AdminSession; title: string }): JSX.Element {
  const t = useT(adminCore)
  const input = useRef<HTMLInputElement>(null)
  // `autofocus` acts only on page load; this step replaces the sign-in form without one
  useEffect(() => input.current?.focus(), [])
  const busy = useStore(session.store, (s) => s.busy)
  const error = useStore(session.store, (s) => s.error)
  const submit = (e: Event): void => {
    const code = totpCode(formValues(e).code ?? '')
    if (code === null) {
      session.store.set({ error: t('totp.invalid') })
      return
    }
    void session.submitTotp(code)
  }
  return (
    <main class="login">
      <form class="login-card" onSubmit={submit}>
        <div class="login-brand">
          <img class="brand-mark" src="./favicon.svg" alt="" width={36} height={36} />
          <div>
            <h1>{title}</h1>
            <p class="login-sub">{t('totp.title')}</p>
          </div>
        </div>
        <p class="muted">{t('totp.intro')}</p>
        <label>
          {t('totp.label')}
          <input
            name="code"
            inputMode="numeric"
            autocomplete="one-time-code"
            pattern="[0-9 ]*"
            maxLength={7}
            required
            ref={input}
          />
        </label>
        <ErrorText error={error} />
        <button class="primary lg" type="submit" disabled={busy}>
          {busy ? t('totp.busy') : t('totp.submit')}
        </button>
        <button type="button" class="link login-back" onClick={() => session.cancelTotp()}>
          {t('totp.back')}
        </button>
      </form>
    </main>
  )
}
