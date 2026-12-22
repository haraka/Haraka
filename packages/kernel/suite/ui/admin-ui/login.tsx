import type { JSX } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import type { AdminSession } from '../../src/admin-ui/session.ts'
import { totpCode } from '../../src/admin-ui/validate.ts'
import { formValues, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { getPasskey, passkeysSupported } from './passkey.ts'
import { ErrorText } from './widgets.tsx'

export function Login({ session, title }: { session: AdminSession; title: string }): JSX.Element {
  const busy = useStore(session.store, (s) => s.busy)
  const error = useStore(session.store, (s) => s.error)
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
            <p class="login-sub">Sign in to manage your mail server.</p>
          </div>
        </div>
        <label>
          Username or email
          <input name="username" type="text" autocomplete="username" required autofocus />
        </label>
        <label>
          Password
          <input name="password" type="password" autocomplete="current-password" required />
        </label>
        <label class="check login-remember">
          <input name="remember" type="checkbox" checked />
          Keep me signed in on this device
        </label>
        <ErrorText error={error} />
        <button class="primary lg" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        {passkeysSupported() ? (
          <>
            <div class="login-divider" aria-hidden="true">
              <span>or</span>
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
              <span>Sign in with a passkey</span>
            </button>
          </>
        ) : null}
      </form>
    </main>
  )
}

export function TotpStep({ session, title }: { session: AdminSession; title: string }): JSX.Element {
  const input = useRef<HTMLInputElement>(null)
  // `autofocus` acts only on page load; this step replaces the sign-in form without one
  useEffect(() => input.current?.focus(), [])
  const busy = useStore(session.store, (s) => s.busy)
  const error = useStore(session.store, (s) => s.error)
  const submit = (e: Event): void => {
    const code = totpCode(formValues(e).code ?? '')
    if (code === null) {
      session.store.set({ error: 'Enter the six digits your authenticator app shows.' })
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
            <p class="login-sub">Two-step verification</p>
          </div>
        </div>
        <p class="muted">This account uses two-step sign-in. Enter the code from your authenticator app.</p>
        <label>
          Authentication code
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
          {busy ? 'Checking…' : 'Verify'}
        </button>
        <button type="button" class="link login-back" onClick={() => session.cancelTotp()}>
          Back
        </button>
      </form>
    </main>
  )
}
