import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  type ChangeKind,
  type DoctorReport,
  type PlannedChange,
  type ProviderCredentialsInput,
  type PublishInfo,
  type PublishPreview,
  recordLabel,
} from '../../src/admin-ui/onboard.ts'
import { written } from '../../src/admin-ui/publish-wait.ts'
import { DnsHostNote } from './dns.tsx'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { PublishWait } from './publish-wait.tsx'
import { Badge, Card, ConfirmButton, CopyButton, ErrorText, Loading, Table } from './widgets.tsx'

const KIND: Readonly<Record<ChangeKind, { label: string; badge: string }>> = {
  create: { label: 'Create', badge: 'ok' },
  update: { label: 'Update', badge: 'warn' },
  unchanged: { label: 'Unchanged', badge: 'muted' },
  conflict: { label: 'Conflict', badge: 'error' },
  manual: { label: 'By hand', badge: 'muted' },
}

function credentialsText(c: Readonly<Record<string, string>>): string {
  if (c.provider === 'cloudflare') return `the Cloudflare API token ${c.token}`
  if (c.mode === 'role') return "this server's AWS role"
  return `the Route 53 access key ${c.accessKeyId}`
}

/** The DNS host, its credentials, and one button: preview the changes, accept conflicts, apply, check. */
export function PublishCard({
  domain,
  onPublished,
}: {
  domain: string
  onPublished: (report: DoctorReport) => void
}): JSX.Element {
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
      <Card title="Publish DNS records">
        <ErrorText error={info.error} />
        {info.error ? null : <Loading what="the DNS host" />}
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
      notify(`Published ${count} change${count === 1 ? '' : 's'} at ${provider?.name}`)
      setWaiting({ changes: written(result.changes, accepted), report: result.report })
    })
  return (
    <Card title="Publish DNS records">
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
          Add the records below at{' '}
          {provider ? (
            <a href={provider.docs} target="_blank" rel="noopener noreferrer">
              {provider.name}
            </a>
          ) : (
            'your DNS host'
          )}
          : copy each value, or download them as a zone file to import.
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
            <span>Publishing with {credentialsText(data.credentials)}.</span>
            <button type="button" class="ghost small" onClick={() => setEditing(true)}>
              Change credentials
            </button>
            <ConfirmButton
              label="Forget"
              confirm="Forget these credentials?"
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
              {action.busy && !preview ? 'Reading the zone…' : preview ? 'Preview again' : 'Preview changes'}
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
                  {action.busy
                    ? 'Publishing…'
                    : count
                      ? `Apply ${count} change${count === 1 ? '' : 's'}`
                      : 'Nothing to apply'}
                </button>
                <span class="muted">
                  Only these changes are written; nothing else in {preview.zone} is touched. Resolvers may show the old
                  answers until the TTL runs out.
                </span>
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
  return (
    <Table label="DNS changes">
      <thead>
        <tr>
          <th scope="col">Change</th>
          <th scope="col">Record</th>
          <th scope="col">Value</th>
          <th scope="col">Why</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((c) => (
          <tr key={c.id} data-change={c.id} data-kind={c.kind}>
            <td>
              <Badge kind={KIND[c.kind].badge}>{KIND[c.kind].label}</Badge>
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
                <div class="muted small-text break">now: {c.found.join(', ')}</div>
              ) : null}
            </td>
            <td class="break">
              {c.kind === 'unchanged' ? null : c.reason}
              {c.kind === 'conflict' ? (
                <label class="inline-check">
                  <input
                    type="checkbox"
                    checked={accepted.has(c.id)}
                    onChange={(e) => onToggle(c.id, (e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span>Replace {recordLabel(c.id)}</span>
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
      notify(`${provider?.name} credentials saved`)
      onSaved()
    })
  }
  return (
    <form class="form" onSubmit={save} autocomplete="off">
      <ErrorText error={action.error} />
      {provider?.id === 'cloudflare' ? (
        <>
          <p class="muted">
            Create an API token with <strong>Zone · DNS · Edit</strong> for the zone{' '}
            <strong class="mono">{info.host.zone}</strong> only (Cloudflare dashboard → My Profile → API Tokens). It is
            stored encrypted and never shown again.
          </p>
          <label>
            API token
            <input name="token" type="password" required autocomplete="off" spellcheck={false} />
          </label>
        </>
      ) : (
        <>
          <fieldset class="radios">
            <legend>Route 53 access</legend>
            <label>
              <input type="radio" name="mode" checked={mode === 'keys'} onChange={() => setMode('keys')} /> An access
              key
            </label>
            <label>
              <input type="radio" name="mode" checked={mode === 'role'} onChange={() => setMode('role')} /> This
              server's AWS role (EC2 instance profile)
            </label>
          </fieldset>
          {mode === 'keys' ? (
            <>
              <label>
                Access key ID
                <input name="accessKeyId" required autocomplete="off" spellcheck={false} />
              </label>
              <label>
                Secret access key
                <input name="secretAccessKey" type="password" required autocomplete="off" spellcheck={false} />
              </label>
            </>
          ) : null}
          <label>
            Hosted zone ID (optional)
            <input name="hostedZoneId" placeholder="Z0123456789ABC" autocomplete="off" spellcheck={false} />
          </label>
          {info.policy ? (
            <details class="policy">
              <summary>IAM policy for these credentials (this zone only)</summary>
              <pre class="mono">{info.policy}</pre>
              <CopyButton text={info.policy} label="IAM policy" />
            </details>
          ) : null}
          <p class="muted">The keys are checked against Route 53, stored encrypted, and never shown again.</p>
        </>
      )}
      <p class="buttons">
        <button type="submit" class="primary" disabled={action.busy}>
          {action.busy ? 'Checking…' : 'Save credentials'}
        </button>
        {onCancel ? (
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
        ) : null}
      </p>
    </form>
  )
}
