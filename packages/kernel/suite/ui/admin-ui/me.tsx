import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import type { TotpEnrolment } from '../../src/admin-ui/auth.ts'
import { qrPath } from '../../src/admin-ui/qr.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { passwordProblem, totpCode } from '../../src/admin-ui/validate.ts'
import type { Credential } from '../../src/admin-ui/directory.ts'
import { adminAccounts } from './accounts.i18n.ts'
import { AppPasswords, RevokeAppPasswords, ROLE_BADGES } from './accounts.tsx'
import { ConnectedApps } from './connected.tsx'
import { formValues, type Loaded, useAction, useApp, useLoad } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { adminMe } from './me.i18n.ts'
import { createPasskey, passkeysSupported } from './passkey.ts'
import { useRecentSignIn } from './reauth.tsx'
import { Badge, Card, ConfirmButton, CopyButton, EmptyState, ErrorText, Page, Table } from './widgets.tsx'

export function Me(): JSX.Element {
  const { session } = useApp()
  const t = useT(adminMe)
  const roles = useT(adminAccounts)
  const me = session.store.get().principal
  const creds = useLoad(() => session.me.credentials(), [])
  const { guard, prompt } = useRecentSignIn()
  return (
    <Page title={t('title')}>
      {prompt}
      {me ? (
        <div class="card">
          <dl class="fields">
            <dt>{t('username')}</dt>
            <dd class="mono">{me.name}</dd>
            <dt>{t('addresses')}</dt>
            <dd class="mono break">{me.emails.join(', ')}</dd>
            {me.roles?.length ? (
              <>
                <dt>{t('roles')}</dt>
                <dd>
                  <span class="badge-group">
                    {me.roles.map((r) => (
                      <Badge key={r} kind="muted">
                        {roles(ROLE_BADGES[r])}
                      </Badge>
                    ))}
                  </span>
                </dd>
              </>
            ) : null}
          </dl>
        </div>
      ) : null}
      <LanguageCard />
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

/** The person's language: kept in the account, or on this device alone where the sign-in has no account. */
function LanguageCard(): JSX.Element {
  const { session } = useApp()
  const t = useT(adminMe)
  const action = useAction()
  const [choice, setChoice] = useState(session.languageChoice)
  const deviceOnly = session.state.language?.mailbox !== true
  const change = (e: Event) => {
    const value = (e.currentTarget as HTMLSelectElement).value
    void action.run(async () => {
      await session.setLanguage(value)
      setChoice(value)
    })
  }
  return (
    <Card title={t('language.title')}>
      <label>
        {t('language.label')}
        <select name="language" value={choice} onChange={change} disabled={action.busy}>
          <option value="">{t('language.automatic')}</option>
          <option value="en">{t('language.english')}</option>
          <option value="fr-CA">{t('language.french')}</option>
        </select>
      </label>
      <p class="muted">{t('language.help')}</p>
      {deviceOnly ? <p class="muted">{t('language.deviceOnly')}</p> : null}
      <ErrorText error={action.error} />
    </Card>
  )
}

/** Where this account's files mount over WebDAV (`/dav/files/<account>/`, on the host that serves this page). */
function FilesAddress({ account }: { account: string }): JSX.Element {
  const t = useT(adminMe)
  const address = `${location.origin}/dav/files/${encodeURIComponent(account)}/`
  return (
    <Card title={t('files.title')}>
      <p class="muted">{t('files.intro')}</p>
      <p>
        <span class="mono break">{address}</span> <CopyButton text={address} label={t('files.copyName')} />
      </p>
    </Card>
  )
}

function SignOutEverywhere(): JSX.Element {
  const { session } = useApp()
  const t = useT(adminMe)
  const action = useAction()
  return (
    <Card title={t('signout.title')}>
      <p class="muted">{t('signout.note')}</p>
      <ErrorText error={action.error} />
      <ConfirmButton
        label={t('signout.title')}
        confirm={t('signout.confirm')}
        onConfirm={() => action.run(() => session.signOutEverywhere())}
      />
    </Card>
  )
}

function ChangePassword({ creds }: { creds: Loaded<readonly Credential[]> }): JSX.Element {
  const { session, notify } = useApp()
  const t = useT(adminMe)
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
      notify(t(revokeAppPasswords ? 'password.doneRevoked' : 'password.done'))
      if (revokeAppPasswords) creds.reload()
    })
  }
  return (
    <Card title={t('password.title')}>
      <form class="form" onSubmit={submit}>
        <label>
          {t('password.current')}
          <input name="current" type="password" autocomplete="current-password" required />
        </label>
        <label>
          {t('password.new')}
          <input name="new" type="password" autocomplete="new-password" required />
        </label>
        <label>
          {t('password.repeat')}
          <input name="confirm" type="password" autocomplete="new-password" required />
        </label>
        <RevokeAppPasswords creds={creds} />
        <ErrorText error={problem ?? action.error} />
        <button type="submit" disabled={action.busy}>
          {t('password.title')}
        </button>
      </form>
    </Card>
  )
}

/** `useRecentSignIn().guard`: runs a change that needs a recent sign-in, asking for the password when it is older. */
type Guard = ReturnType<typeof useRecentSignIn>['guard']

function TwoStep({ creds, guard }: { creds: Loaded<readonly Credential[]>; guard: Guard }): JSX.Element {
  const { session, notify } = useApp()
  const t = useT(adminMe)
  const action = useAction()
  const [enrolment, setEnrolment] = useState<TotpEnrolment | null>(null)
  const enrolled = (creds.data ?? []).some((c) => c.kind === 'totp')
  const code = (e: Event): string | null => {
    const c = totpCode(formValues(e).code ?? '')
    if (c === null) void action.run(() => Promise.reject(new Error(t('twostep.problem.code'))))
    return c
  }
  const confirm = (e: Event) => {
    const c = code(e)
    if (c === null) return
    void action.run(async () => {
      await session.auth.totpConfirm(c)
      setEnrolment(null)
      notify(t('twostep.enabled'))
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
      notify(t('twostep.disabled'))
      creds.reload()
    })
  }
  return (
    <Card title={t('twostep.title')}>
      <p>
        <Trans
          ns={adminMe}
          k="twostep.status"
          slots={{
            state: enrolled ? (
              <Badge kind="ok">{t('twostep.on')}</Badge>
            ) : (
              <Badge kind="muted">{t('twostep.off')}</Badge>
            ),
          }}
        />{' '}
        <span class="muted">{t('twostep.intro')}</span>
      </p>
      <ErrorText error={creds.error ?? action.error} />
      {enrolled ? (
        <form class="inline" onSubmit={disable}>
          <label>
            {t('twostep.offCode')}
            <input name="code" inputMode="numeric" autocomplete="one-time-code" maxLength={7} required />
          </label>
          <button type="submit" class="danger" disabled={action.busy}>
            {t('twostep.turnOff')}
          </button>
        </form>
      ) : enrolment ? (
        <div class="enrol">
          <QrCode text={enrolment.uri} label={t('twostep.qr')} />
          <div>
            <p>{t('twostep.scan')}</p>
            <p>
              <code class="mono" data-totp-secret>
                {enrolment.secret}
              </code>{' '}
              <CopyButton text={enrolment.secret} label={t('twostep.copyName')} />
            </p>
            <form class="inline" onSubmit={confirm}>
              <label>
                {t('twostep.appCode')}
                <input name="code" inputMode="numeric" autocomplete="one-time-code" maxLength={7} required autofocus />
              </label>
              <button type="submit" class="primary" disabled={action.busy}>
                {t('twostep.turnOn')}
              </button>
              <button type="button" onClick={() => setEnrolment(null)}>
                {t('twostep.cancel')}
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
          {t('twostep.setup')}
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
  const t = useT(adminMe)
  const action = useAction()
  const keys = (creds.data ?? []).filter((c) => c.kind === 'webauthn')
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const label = (formValues(e).label ?? '').trim() || t('passkeys.default')
    void action.run(async () => {
      const options = await guard(() => session.auth.passkeyRegisterOptions())
      await session.auth.passkeyRegister(await createPasskey(options), label)
      form.reset()
      notify(t('passkeys.added', { name: label }))
      creds.reload()
    })
  }
  return (
    <Card title={t('passkeys.title')}>
      <p class="muted">{t('passkeys.intro')}</p>
      <ErrorText error={creds.error ?? action.error} />
      {keys.length === 0 ? (
        <EmptyState icon="key" inline title={t('passkeys.empty')} />
      ) : (
        <Table label={t('passkeys.title')}>
          <thead>
            <tr>
              <th scope="col">{t('passkeys.col.label')}</th>
              <th scope="col">{t('passkeys.col.added')}</th>
              <th scope="col">{t('passkeys.col.lastUsed')}</th>
              <th scope="col">{t('passkeys.col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((k) => (
              <tr key={k.id}>
                <th scope="row">{k.label ?? t('passkeys.default')}</th>
                <td class="tnum">{formatTime(k.createdAt)}</td>
                <td class="tnum">{k.lastUsedAt ? formatTime(k.lastUsedAt) : t('passkeys.never')}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('passkeys.remove')}
                      confirm={t('passkeys.remove.confirm', { name: k.label ?? t('passkeys.default') })}
                      onConfirm={() =>
                        action.run(async () => {
                          await guard(() => session.me.revoke(k.id))
                          notify(t('passkeys.removed', { name: k.label ?? t('passkeys.default') }))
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
            {t('passkeys.form.label')}
            <input name="label" placeholder={t('passkeys.form.placeholder')} autocomplete="off" />
          </label>
          <button type="submit" disabled={action.busy}>
            {t('passkeys.form.submit')}
          </button>
        </form>
      ) : (
        <p class="muted">{t('passkeys.unsupported')}</p>
      )}
    </Card>
  )
}
