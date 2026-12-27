import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  type ChangeKind,
  type DoctorReport,
  type PlannedChange,
  type ProviderCredentialsInput,
  type PublishInfo,
  type PublishPreview,
  onboardText,
  recordLabel,
} from '../../src/admin-ui/onboard.ts'
import { onboard } from '../../src/admin-ui/onboard.i18n.ts'
import { adminPublish } from '../../src/admin-ui/publish.i18n.ts'
import { written } from '../../src/admin-ui/publish-wait.ts'
import { adminCore } from './core.i18n.ts'
import { DnsHostNote } from './dns.tsx'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { PublishWait } from './publish-wait.tsx'
import { Badge, Card, ConfirmButton, CopyButton, ErrorText, Loading, Table } from './widgets.tsx'

const KIND = {
  create: { label: 'kind.create', badge: 'ok' },
  update: { label: 'kind.update', badge: 'warn' },
  unchanged: { label: 'kind.unchanged', badge: 'muted' },
  conflict: { label: 'kind.conflict', badge: 'error' },
  manual: { label: 'kind.manual', badge: 'muted' },
} as const satisfies Readonly<Record<ChangeKind, { label: string; badge: string }>>

function credentialsText(c: Readonly<Record<string, string>>): string {
  if (c.provider === 'cloudflare') return adminPublish.t('creds.cloudflare', { value: c.token ?? '' })
  if (c.mode === 'role') return adminPublish.t('creds.role')
  return adminPublish.t('creds.route53', { key: c.accessKeyId ?? '' })
}

/** The DNS host, its credentials, and one button: preview the changes, accept conflicts, apply, check. */
export function PublishCard({
  domain,
  onPublished,
}: {
  domain: string
  onPublished: (report: DoctorReport) => void
}): JSX.Element {
  const t = useT(adminPublish)
  const { session, notify } = useApp()
  const info = useLoad(() => session.onboard.publishInfo(domain), [domain])
  const [editing, setEditing] = useState(false)
  const [preview, setPreview] = useState<PublishPreview | null>(null)
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set())
  const [waiting, setWaiting] = useState<{ changes: PlannedChange[]; report: DoctorReport } | null>(null)
  const action = useAction()
  const data = info.data
  if (data === undefined)
    return (
      <Card id="card-publish-dns-records" title={t('title')}>
        <ErrorText error={info.error} />
        {info.error ? null : <Loading message={t('loading.host')} />}
      </Card>
    )
  const provider = data.host.provider
  const runPreview = () =>
    action.run(async () => {
      setPreview(await session.onboard.previewPublish(domain))
      setAccepted(new Set())
    })
  const count = preview
    ? preview.changes.filter(
        (c) => c.kind === 'create' || c.kind === 'update' || (c.kind === 'conflict' && accepted.has(c.id)),
      ).length
    : 0
  const apply = () =>
    action.run(async () => {
      const result = await session.onboard.publish(domain, [...accepted])
      setPreview(null)
      notify(t('published', { count, provider: provider?.name ?? '' }))
      setWaiting({ changes: written(result.changes, accepted), report: result.report })
    })
  return (
    <Card id="card-publish-dns-records" title={t('title')}>
      {waiting ? (
        <PublishWait
          domain={domain}
          changes={waiting.changes}
          report={waiting.report}
          onClose={(report) => {
            setWaiting(null)
            onPublished(report)
          }}
        />
      ) : null}
      <DnsHostNote host={data.host} domain={domain} />
      <ErrorText error={action.error} />
      {!provider?.publish ? (
        <p>
          <Trans
            ns={adminPublish}
            k="manual"
            slots={{
              host: provider ? (
                <a href={provider.docs} target="_blank" rel="noopener noreferrer">
                  {provider.name}
                </a>
              ) : (
                t('manual.host')
              ),
            }}
          />
        </p>
      ) : data.credentials === null || editing ? (
        <CredentialsForm
          domain={domain}
          info={data}
          onSaved={() => {
            setEditing(false)
            info.reload()
          }}
          onCancel={data.credentials === null ? null : () => setEditing(false)}
        />
      ) : (
        <>
          <p class="publish-creds">
            <span>{credentialsText(data.credentials)}</span>
            <button type="button" class="ghost small" onClick={() => setEditing(true)}>
              {t('creds.change')}
            </button>
            <ConfirmButton
              label={t('creds.forget')}
              confirm={t('creds.forget.confirm')}
              onConfirm={() =>
                action.run(async () => {
                  await session.onboard.removeCredentials(domain)
                  setPreview(null)
                  info.reload()
                })
              }
            />
          </p>
          <p class="buttons">
            <button type="button" class="primary" disabled={action.busy} onClick={runPreview}>
              {action.busy && !preview ? t('preview.reading') : preview ? t('preview.again') : t('preview.run')}
            </button>
          </p>
          {preview ? (
            <>
              <ChangesTable
                changes={preview.changes}
                accepted={accepted}
                onToggle={(id, on) => {
                  const next = new Set(accepted)
                  if (on) next.add(id)
                  else next.delete(id)
                  setAccepted(next)
                }}
              />
              <p class="buttons">
                <button type="button" class="primary" disabled={action.busy || count === 0} onClick={apply}>
                  {action.busy ? t('apply.busy') : count ? t('apply.count', { count }) : t('apply.none')}
                </button>
                <span class="muted">{t('apply.note', { zone: preview.zone })}</span>
              </p>
            </>
          ) : null}
        </>
      )}
    </Card>
  )
}

function ChangesTable({
  changes,
  accepted,
  onToggle,
}: {
  changes: readonly PlannedChange[]
  accepted: ReadonlySet<string>
  onToggle: (id: string, on: boolean) => void
}): JSX.Element {
  const t = useT(adminPublish)
  const o = useT(onboard)
  return (
    <Table label={t('changes.table')}>
      <thead>
        <tr>
          <th scope="col">{t('col.change')}</th>
          <th scope="col">{t('col.record')}</th>
          <th scope="col">{t('col.value')}</th>
          <th scope="col">{t('col.why')}</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((c) => (
          <tr key={c.id} data-change={c.id} data-kind={c.kind}>
            <td>
              <Badge kind={KIND[c.kind].badge}>{t(KIND[c.kind].label)}</Badge>
            </td>
            <th scope="row">
              <div class="record-title">{recordLabel(c.id)}</div>
              <div class="mono small-text break">
                {c.record.type} {c.record.name}
              </div>
            </th>
            <td class="value">
              <code class="mono break">{c.value}</code>
              {c.kind === 'update' || c.kind === 'conflict' ? (
                <div class="muted small-text break">{t('changes.now', { found: c.found.join(', ') })}</div>
              ) : null}
            </td>
            <td class="break">
              {c.kind === 'unchanged' ? null : onboardText(c.text, c.reason, o)}
              {c.kind === 'conflict' ? (
                <label class="inline-check">
                  <input
                    type="checkbox"
                    checked={accepted.has(c.id)}
                    onChange={(e) => onToggle(c.id, (e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>{t('changes.replace', { record: recordLabel(c.id) })}</span>
                </label>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </Table>
  )
}

function CredentialsForm({
  domain,
  info,
  onSaved,
  onCancel,
}: {
  domain: string
  info: PublishInfo
  onSaved: () => void
  onCancel: (() => void) | null
}): JSX.Element {
  const t = useT(adminPublish)
  const core = useT(adminCore)
  const { session, notify } = useApp()
  const action = useAction()
  const provider = info.host.provider
  const [mode, setMode] = useState<'keys' | 'role'>('keys')
  const save = (e: Event) => {
    const f = formValues(e)
    const zoneId = f.hostedZoneId ? { hostedZoneId: f.hostedZoneId } : {}
    const input: ProviderCredentialsInput =
      provider?.id === 'cloudflare'
        ? { provider: 'cloudflare', token: f.token ?? '' }
        : mode === 'role'
          ? { provider: 'route53', mode: 'role', ...zoneId }
          : {
              provider: 'route53',
              mode: 'keys',
              accessKeyId: f.accessKeyId ?? '',
              secretAccessKey: f.secretAccessKey ?? '',
              ...zoneId,
            }
    void action.run(async () => {
      await session.onboard.saveCredentials(domain, input)
      notify(t('creds.saved', { provider: provider?.name ?? '' }))
      onSaved()
    })
  }
  return (
    <form class="form" onSubmit={save} autocomplete="off">
      <ErrorText error={action.error} />
      {provider?.id === 'cloudflare' ? (
        <>
          <p class="muted">
            <Trans
              ns={adminPublish}
              k="cf.help"
              slots={{
                scope: <strong>Zone · DNS · Edit</strong>,
                zone: <strong class="mono">{info.host.zone}</strong>,
              }}
            />
          </p>
          <label>
            {t('cf.token')}
            <input name="token" type="password" required autocomplete="off" spellcheck={false} />
          </label>
        </>
      ) : (
        <>
          <fieldset class="radios">
            <legend>{t('r53.legend')}</legend>
            <label>
              <input type="radio" name="mode" checked={mode === 'keys'} onChange={() => setMode('keys')} />{' '}
              {t('r53.keys')}
            </label>
            <label>
              <input type="radio" name="mode" checked={mode === 'role'} onChange={() => setMode('role')} />{' '}
              {t('r53.role')}
            </label>
          </fieldset>
          {mode === 'keys' ? (
            <>
              <label>
                {t('r53.keyId')}
                <input name="accessKeyId" required autocomplete="off" spellcheck={false} />
              </label>
              <label>
                {t('r53.secret')}
                <input name="secretAccessKey" type="password" required autocomplete="off" spellcheck={false} />
              </label>
            </>
          ) : null}
          <label>
            {t('r53.zoneId')}
            <input name="hostedZoneId" placeholder="Z0123456789ABC" autocomplete="off" spellcheck={false} />
          </label>
          {info.policy ? (
            <details class="policy">
              <summary>{t('r53.policy')}</summary>
              <pre class="mono">{info.policy}</pre>
              <CopyButton text={info.policy} label={t('r53.policy.copy')} />
            </details>
          ) : null}
          <p class="muted">{t('r53.note')}</p>
        </>
      )}
      <p class="buttons">
        <button type="submit" class="primary" disabled={action.busy}>
          {action.busy ? t('creds.checking') : t('creds.save')}
        </button>
        {onCancel ? (
          <button type="button" onClick={onCancel}>
            {core('action.cancel')}
          </button>
        ) : null}
      </p>
    </form>
  )
}
