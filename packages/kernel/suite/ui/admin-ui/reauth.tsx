import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { ApiError } from '../../src/admin-ui/api.ts'
import { describeError } from '../../src/admin-ui/format.ts'
import { formValues, useApp } from './hooks.ts'
import { ErrorText } from './widgets.tsx'

interface Pending {
  /** Settles the guarded call: never rejects. */
  retry(): Promise<void>
  cancel(): void
}

/**
 * `guard(work)` runs `work`; when the server wants a recent sign-in (`reauth-required`), `prompt` asks for the password
 * (and the two-step code when the account has one), then `work` runs again.
 */
export function useRecentSignIn(): {
  guard: <T>(work: () => Promise<T>) => Promise<T>
  prompt: JSX.Element | null
} {
  const [pending, setPending] = useState<Pending | null>(null)
  const guard = async <T,>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work()
    } catch (err) {
      if (!(err instanceof ApiError && err.type === 'reauth-required')) throw err
      return new Promise<T>((resolve, reject) =>
        setPending({
          retry: () => work().then(resolve, reject),
          cancel: () => reject(new Error('Cancelled: confirm your password to make this change.')),
        }),
      )
    }
  }
  const prompt = pending ? <ConfirmPassword pending={pending} done={() => setPending(null)} /> : null
  return { guard, prompt }
}

function ConfirmPassword({ pending, done }: { pending: Pending; done: () => void }): JSX.Element {
  const { session } = useApp()
  const dialog = useRef<HTMLDialogElement>(null)
  const [needCode, setNeedCode] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => dialog.current?.showModal(), [])
  const close = () => {
    dialog.current?.close()
    done()
  }
  const cancel = () => {
    pending.cancel()
    close()
  }
  const submit = async (e: Event) => {
    const f = formValues(e)
    setBusy(true)
    setError(null)
    try {
      await session.auth.reauth(f.password ?? '', f.totp?.trim() || undefined)
    } catch (err) {
      setBusy(false)
      if (err instanceof ApiError && err.type === 'totp-required') setNeedCode(true)
      else setError(describeError(err))
      return
    }
    close()
    await pending.retry()
  }
  return (
    <dialog
      ref={dialog}
      class="reauth-dialog"
      aria-labelledby="reauth-title"
      onCancel={(e) => {
        e.preventDefault()
        cancel()
      }}
    >
      <h2 id="reauth-title">Confirm your password</h2>
      <p class="muted">This change needs a sign-in from the last 5 minutes.</p>
      <form class="form" onSubmit={(e) => void submit(e)}>
        <label>
          Password
          <input name="password" type="password" autocomplete="current-password" required autofocus />
        </label>
        {needCode ? (
          <label>
            Code from your authenticator app
            <input name="totp" inputMode="numeric" autocomplete="one-time-code" maxLength={7} required autofocus />
          </label>
        ) : null}
        <ErrorText error={error} />
        <div class="buttons">
          <button type="submit" class="primary" disabled={busy}>
            Confirm
          </button>
          <button type="button" onClick={cancel}>
            Cancel
          </button>
        </div>
      </form>
    </dialog>
  )
}
