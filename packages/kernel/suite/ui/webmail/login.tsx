import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { type AuthClient, AuthError } from '../../src/webmail/auth.ts'
import { signin } from '../../src/webmail/auth.i18n.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { getPasskey, passkeysSupported } from './passkey.ts'

export function Login({ auth, title, onDone }: { auth: AuthClient; title: string; onDone: () => void }): JSX.Element {
  const t = useT(signin)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [needCode, setNeedCode] = useState(false)
  const usernameField = useRef<HTMLInputElement>(null)
  const codeField = useRef<HTMLInputElement>(null)
  // Not the `autofocus` attribute: WebKit applies it at its next rendering update, which pulls the focus back from a
  // field the person has already moved to.
  useLayoutEffect(() => usernameField.current?.focus(), [])
  // the code field appears after the first submit
  useEffect(() => {
    if (needCode) codeField.current?.focus()
  }, [needCode])
  const submit = async (e: Event): Promise<void> => {
    e.preventDefault()
    const form = new FormData(e.currentTarget as HTMLFormElement)
    setBusy(true)
    setError(null)
    try {
      const code = String(form.get('totp') ?? '').trim()
      await auth.login(
        String(form.get('username') ?? '').trim(),
        String(form.get('password') ?? ''),
        code || undefined,
        form.get('remember') !== null,
      )
      onDone()
    } catch (err) {
      if (err instanceof AuthError && err.code === 'totp-required') setNeedCode(true)
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const passkey = async (e: Event): Promise<void> => {
    const form = new FormData((e.currentTarget as HTMLButtonElement).form as HTMLFormElement)
    const username = String(form.get('username') ?? '').trim()
    setBusy(true)
    setError(null)
    try {
      await auth.passkeyLogin(
        await getPasskey(await auth.passkeyLoginOptions(username || undefined)),
        form.get('remember') !== null,
      )
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <main class="login">
      <form class="login-card" onSubmit={submit}>
        <header class="login-head">
          <img class="login-logo" src="./favicon.svg" alt="" width={40} height={40} />
          <h1>{title}</h1>
          <p class="login-sub">{t('login.subtitle')}</p>
        </header>
        <label>
          {t('login.email')}
          <input ref={usernameField} name="username" type="email" autocomplete="username" required />
        </label>
        <label>
          {t('login.password')}
          <input name="password" type="password" autocomplete="current-password" required />
        </label>
        {needCode ? (
          <label>
            {t('login.code')}
            <input
              ref={codeField}
              name="totp"
              inputMode="numeric"
              autocomplete="one-time-code"
              pattern="[0-9]*"
              required
            />
          </label>
        ) : null}
        <label class="login-remember">
          <input name="remember" type="checkbox" checked />
          {t('login.remember')}
        </label>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <button class="primary" type="submit" disabled={busy}>
          {busy ? t('login.busy') : t('login.submit')}
        </button>
        {auth.passkeys && passkeysSupported() ? (
          <>
            <div class="login-divider" aria-hidden="true">
              <span>{t('login.or')}</span>
            </div>
            <button type="button" class="login-passkey" disabled={busy} onClick={(e) => void passkey(e)}>
              <Icon name="key" />
              <span>{t('login.passkey')}</span>
            </button>
          </>
        ) : null}
      </form>
    </main>
  )
}
