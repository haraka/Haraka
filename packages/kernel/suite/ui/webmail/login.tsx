import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { type AuthClient, AuthError } from '../../src/webmail/auth.ts'

export function Login({ auth, title, onDone }: { auth: AuthClient; title: string; onDone: () => void }): JSX.Element {
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [needCode, setNeedCode] = useState(false)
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
  return (
    <main class="login">
      <form class="login-card" onSubmit={submit}>
        <header class="login-head">
          <img class="login-logo" src="./favicon.svg" alt="" width={40} height={40} />
          <h1>{title}</h1>
          <p class="login-sub">Sign in to your mailbox</p>
        </header>
        <label>
          Email address
          <input name="username" type="email" autocomplete="username" required autofocus />
        </label>
        <label>
          Password
          <input name="password" type="password" autocomplete="current-password" required />
        </label>
        {needCode ? (
          <label>
            Authentication code
            <input name="totp" inputMode="numeric" autocomplete="one-time-code" pattern="[0-9]*" required autofocus />
          </label>
        ) : null}
        <label class="login-remember">
          <input name="remember" type="checkbox" checked />
          Keep me signed in on this device
        </label>
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <button class="primary" type="submit" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </main>
  )
}
