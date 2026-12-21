import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import type { TotpEnrolment } from '../../src/admin-ui/auth.ts'
import { qrPath } from '../../src/admin-ui/qr.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { passwordProblem, totpCode } from '../../src/admin-ui/validate.ts'
import type { Credential } from '../../src/admin-ui/directory.ts'
import { AppPasswords, RevokeAppPasswords } from './accounts.tsx'
import { ConnectedApps } from './connected.tsx'
import { formValues, type Loaded, useAction, useApp, useLoad } from './hooks.ts'
import { createPasskey, passkeysSupported } from './passkey.ts'
import { useRecentSignIn } from './reauth.tsx'
import { Badge, Card, ConfirmButton, CopyButton, EmptyState, ErrorText, Page, Table } from './widgets.tsx'

export function Me(): JSX.Element {
  const { session } = useApp()
  const me = session.store.get().principal
  const creds = useLoad(() => session.me.credentials(), [])
  const { guard, prompt } = useRecentSignIn()
  return (
    <Page title="My account">
      {prompt}
      {me ? (
        <div class="card">
          <dl class="fields">
            <dt>Username</dt>
            <dd class="mono">{me.name}</dd>
            <dt>Addresses</dt>
            <dd class="mono break">{me.emails.join(', ')}</dd>
            {me.roles?.length ? (
              <>
                <dt>Roles</dt>
                <dd>
                  <span class="badge-group">
                    {me.roles.map((r) => (
                      <Badge key={r} kind="muted">
                        {r}
                      </Badge>
                    ))}
                  </span>
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : null}
      {me?.account ? <FilesAddress account={me.account} /> : null}
      <ChangePassword creds={creds} />
      <TwoStep creds={creds} guard={guard} />
      <Passkeys creds={creds} guard={guard} />
      <AppPasswords
        creds={creds}
        create={(label, scopes) => guard(() => session.me.createAppPassword({ label, scopes }))}
        revoke={(id) => session.me.revoke(id)}
      />
      <ConnectedApps list={() => session.me.grants()} revoke={(id) => session.me.revokeGrant(id)} />
      <SignOutEverywhere />
    </Page>
  )
}

/** Where this account's files mount over WebDAV (`/dav/files/<account>/`, on the host that serves this page). */
function FilesAddress({ account }: { account: string }): JSX.Element {
  const address = `${location.origin}/dav/files/${encodeURIComponent(account)}/`
  return (
    <Card title="Files">
      <p class="muted">
        Mount your files in Finder, Explorer or rclone with this address, your email address and an app password.
      </p>
      <p>
        <span class="mono break">{address}</span> <CopyButton text={address} label="the WebDAV address" />
      </p>
    </Card>
  )
}

function SignOutEverywhere(): JSX.Element {
  const { session } = useApp()
  const action = useAction()
  return (
    <Card title="Sign out everywhere">
      <p class="muted">
        Signs out every browser and device on this account, this one too, disconnects connected apps and revokes app
        passwords. The password stays.
      </p>
      <ErrorText error={action.error} />
      <ConfirmButton
        label="Sign out everywhere"
        confirm="Sign out of every session, app and app password?"
        onConfirm={() => action.run(() => session.signOutEverywhere())}
      />
    </Card>
  )
}

function ChangePassword({ creds }: { creds: Loaded<readonly Credential[]> }): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const p = passwordProblem(f.new ?? '', f.confirm ?? '')
    setProblem(p)
    if (p) return
    const revokeAppPasswords = f.revokeAppPasswords === 'on'
    void action.run(async () => {
      await session.auth.changePassword(f.current ?? '', f.new ?? '', { revokeAppPasswords })
      form.reset()
      notify(
        revokeAppPasswords
          ? 'Password changed. Other sessions and app passwords of this account were signed out.'
          : 'Password changed. Other sessions of this account were signed out.',
      )
      if (revokeAppPasswords) creds.reload()
    })
  }
  return (
    <Card title="Change password">
      <form class="form" onSubmit={submit}>
        <label>
          Current password
          <input name="current" type="password" autocomplete="current-password" required />
        </label>
        <label>
          New password
          <input name="new" type="password" autocomplete="new-password" required />
        </label>
        <label>
          Repeat new password
          <input name="confirm" type="password" autocomplete="new-password" required />
        </label>
        <RevokeAppPasswords creds={creds} />
        <ErrorText error={problem ?? action.error} />
        <button type="submit" disabled={action.busy}>
          Change password
        </button>
      </form>
    </Card>
  )
}

/** `useRecentSignIn().guard`: runs a change that needs a recent sign-in, asking for the password when it is older. */
type Guard = ReturnType<typeof useRecentSignIn>['guard']

function TwoStep({ creds, guard }: { creds: Loaded<readonly Credential[]>; guard: Guard }): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const [enrolment, setEnrolment] = useState<TotpEnrolment | null>(null)
  const enrolled = (creds.data ?? []).some((c) => c.kind === 'totp')
  const code = (e: Event): string | null => {
    const c = totpCode(formValues(e).code ?? '')
    if (c === null) void action.run(() => Promise.reject(new Error('Enter the six digits your app shows.')))
    return c
  }
  const confirm = (e: Event) => {
    const c = code(e)
    if (c === null) return
    void action.run(async () => {
      await session.auth.totpConfirm(c)
      setEnrolment(null)
      notify('Two-step sign-in is on')
      creds.reload()
    })
  }
  const disable = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const c = code(e)
    if (c === null) return
    void action.run(async () => {
      await guard(() => session.auth.totpDisable(c))
      form.reset()
      notify('Two-step sign-in is off')
      creds.reload()
    })
  }
  return (
    <Card title="Two-step sign-in">
      <p>
        Status: {enrolled ? <Badge kind="ok">on</Badge> : <Badge kind="muted">off</Badge>}{' '}
        <span class="muted">
          With it on, sign-in asks for a code from an authenticator app, and mail clients need app passwords.
        </span>
      </p>
      <ErrorText error={creds.error ?? action.error} />
      {enrolled ? (
        <form class="inline" onSubmit={disable}>
          <label>
            Code to turn it off
            <input name="code" inputMode="numeric" autocomplete="one-time-code" maxLength={7} required />
          </label>
          <button type="submit" class="danger" disabled={action.busy}>
            Turn off
          </button>
        </form>
      ) : enrolment ? (
        <div class="enrol">
          <QrCode text={enrolment.uri} label="QR code for your authenticator app" />
          <div>
            <p>Scan the code with an authenticator app, or type this key:</p>
            <p>
              <code class="mono" data-totp-secret>
                {enrolment.secret}
              </code>{' '}
              <CopyButton text={enrolment.secret} label="authenticator key" />
            </p>
            <form class="inline" onSubmit={confirm}>
              <label>
                Code from the app
                <input name="code" inputMode="numeric" autocomplete="one-time-code" maxLength={7} required autofocus />
              </label>
              <button type="submit" class="primary" disabled={action.busy}>
                Turn on
              </button>
              <button type="button" onClick={() => setEnrolment(null)}>
                Cancel
              </button>
            </form>
          </div>
        </div>
      ) : (
        <button
          type="button"
          disabled={action.busy}
          onClick={() => action.run(async () => setEnrolment(await guard(() => session.auth.totpSetup())))}
        >
          Set up two-step sign-in
        </button>
      )}
    </Card>
  )
}

/** Rendered locally from the `otpauth://` URI (src/qr.ts); the secret never leaves the page. */
function QrCode({ text, label }: { text: string; label: string }): JSX.Element {
  const qr = qrPath(text)
  return (
    <svg class="qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label={label} shape-rendering="crispEdges">
      <rect width={qr.size} height={qr.size} fill="#fff" />
      <path d={qr.d} fill="#000" />
    </svg>
  )
}

function Passkeys({ creds, guard }: { creds: Loaded<readonly Credential[]>; guard: Guard }): JSX.Element {
  const { session, notify } = useApp()
  const action = useAction()
  const keys = (creds.data ?? []).filter((c) => c.kind === 'webauthn')
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const label = (formValues(e).label ?? '').trim() || 'passkey'
    void action.run(async () => {
      const options = await guard(() => session.auth.passkeyRegisterOptions())
      await session.auth.passkeyRegister(await createPasskey(options), label)
      form.reset()
      notify(`Added passkey ${label}`)
      creds.reload()
    })
  }
  return (
    <Card title="Passkeys">
      <p class="muted">A passkey signs you in without a password; your device checks your fingerprint, face or PIN.</p>
      <ErrorText error={creds.error ?? action.error} />
      {keys.length === 0 ? (
        <EmptyState icon="key" inline title="No passkeys." />
      ) : (
        <Table label="Passkeys">
          <thead>
            <tr>
              <th scope="col">Label</th>
              <th scope="col">Added</th>
              <th scope="col">Last used</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <th scope="row">{k.label ?? 'passkey'}</th>
                <td class="tnum">{formatTime(k.createdAt)}</td>
                <td class="tnum">{k.lastUsedAt ? formatTime(k.lastUsedAt) : 'never'}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Remove"
                      confirm={`Remove passkey ${k.label ?? ''}?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await guard(() => session.me.revoke(k.id))
                          notify(`Removed passkey ${k.label ?? ''}`)
                          creds.reload()
                        })
                      }
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {passkeysSupported() ? (
        <form class="inline" onSubmit={add}>
          <label>
            Passkey label
            <input name="label" placeholder="e.g. Laptop" autocomplete="off" />
          </label>
          <button type="submit" disabled={action.busy}>
            Add a passkey
          </button>
        </form>
      ) : (
        <p class="muted">This browser does not support passkeys.</p>
      )}
    </Card>
  )
}
