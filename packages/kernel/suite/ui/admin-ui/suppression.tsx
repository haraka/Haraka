import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime } from '../../src/admin-ui/format.ts'
import {
  importSummary,
  REASONS,
  type SuppressionEntry,
  type SuppressionReason,
} from '../../src/admin-ui/suppression.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const REASON_LABEL: Readonly<Record<SuppressionReason, string>> = {
  bounce: 'Hard bounce',
  complaint: 'Complaint',
  unsubscribe: 'Unsubscribed',
  manual: 'Added by hand',
}

function save(name: string, csv: string): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function Suppression(): JSX.Element {
  const { session, notify } = useApp()
  const [filter, setFilter] = useState<{ tenant: string; reason: SuppressionReason | ''; search: string }>({
    tenant: '',
    reason: '',
    search: '',
  })
  const [more, setMore] = useState<readonly SuppressionEntry[]>([])
  const [next, setNext] = useState<string | null>(null)
  const list = useLoad(async () => {
    const page = await session.suppression.list(filter)
    setMore([])
    setNext(page?.next ?? null)
    return page
  }, [filter])
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  if (list.data === undefined)
    return (
      <Page title="Suppression">
        {list.error ? <ErrorText error={list.error} /> : <Loading what="suppression list" />}
      </Page>
    )
  if (list.data === null)
    return (
      <Page title="Suppression">
        <EmptyState icon="suppression" title="Suppression is off. Add suppression to config/services and restart." />
      </Page>
    )
  const entries = [...list.data.entries, ...more]
  const apply = (e: Event) => {
    const f = formValues(e)
    setFilter({
      tenant: f.tenant?.trim() ?? '',
      reason: (f.reason ?? '') as SuppressionReason | '',
      search: f.search?.trim() ?? '',
    })
  }
  const loadMore = () =>
    action.run(async () => {
      const page = await session.suppression.list({ ...filter, after: next ?? '' })
      setMore((m) => [...m, ...(page?.entries ?? [])])
      setNext(page?.next ?? null)
    })
  const add = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const target = (f.target ?? '').trim()
    setProblem(target.includes('.') ? null : 'Enter an address (user@example.com) or a domain (example.com).')
    if (!target.includes('.')) return
    void action.run(async () => {
      await session.suppression.add(filter.tenant, {
        target,
        reason: (f.reason || 'manual') as SuppressionReason,
        ...(f.expires ? { expires: new Date(f.expires).toISOString() } : {}),
      })
      form.reset()
      notify(`Suppressed ${target}`)
      list.reload()
    })
  }
  const upload = (e: Event) => {
    e.preventDefault()
    const form = e.currentTarget as HTMLFormElement
    const file = (form.elements.namedItem('file') as HTMLInputElement).files?.[0]
    if (!file) return
    void action.run(async () => {
      const result = await session.suppression.import(filter.tenant, await file.text())
      form.reset()
      notify(importSummary(result))
      if (result.invalid.length) setProblem(result.invalid.map((i) => `Line ${i.line}: ${i.error}`).join('\n'))
      list.reload()
    })
  }
  const download = () =>
    action.run(async () => {
      const csv = await session.api.text(session.suppression.exportPath(filter.tenant))
      save(`suppression${filter.tenant ? `-${filter.tenant}` : ''}.csv`, csv)
    })
  return (
    <Page
      title="Suppression"
      actions={
        <button type="button" class="ghost small" onClick={download} disabled={action.busy}>
          Export CSV
        </button>
      }
    >
      <p class="muted">
        Mail is not sent to these addresses and domains: relayed mail to them is refused at RCPT. Hard bounces,
        feedback-loop complaints and one-click unsubscribes add to the list.
      </p>
      <search aria-label="Suppression filter">
        <form class="toolbar" onSubmit={apply}>
          <label>
            Tenant
            <input name="tenant" autocomplete="off" placeholder="(this server)" defaultValue={filter.tenant} />
          </label>
          <label>
            Reason
            <select name="reason" defaultValue={filter.reason}>
              <option value="">Any</option>
              {REASONS.map((r) => (
                <option key={r} value={r}>
                  {REASON_LABEL[r]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Address or domain contains
            <input name="search" autocomplete="off" defaultValue={filter.search} />
          </label>
          <button type="submit">Show</button>
        </form>
      </search>
      <ErrorText error={list.error ?? action.error} />
      {entries.length === 0 ? (
        <EmptyState icon="suppression" title="Nothing is suppressed." />
      ) : (
        <Table label="Suppressed addresses">
          <thead>
            <tr>
              <th scope="col">Address or domain</th>
              <th scope="col">Reason</th>
              <th scope="col">Source</th>
              <th scope="col">Added</th>
              <th scope="col">Expires</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((s) => (
              <tr key={s.target}>
                <th scope="row" class="mono">
                  {s.target}
                </th>
                <td>{REASON_LABEL[s.reason]}</td>
                <td>{s.source}</td>
                <td class="tnum">{formatTime(s.created)}</td>
                <td class="tnum">{s.expires === null ? 'Never' : formatTime(s.expires)}</td>
                <td class="actions">
                  <ConfirmButton
                    label="Remove"
                    class="small"
                    confirm={`Send mail to ${s.target} again?`}
                    onConfirm={() =>
                      action.run(async () => {
                        await session.suppression.remove(filter.tenant, s.target)
                        notify(`Removed ${s.target}`)
                        list.reload()
                      })
                    }
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {next ? (
        <button type="button" class="ghost" onClick={loadMore} disabled={action.busy}>
          More
        </button>
      ) : null}
      <Card title="Suppress an address">
        <form class="form" onSubmit={add}>
          <label>
            Address or domain
            <input name="target" required autocomplete="off" placeholder="user@example.com or example.com" />
          </label>
          <label>
            Reason
            <select name="reason" defaultValue="manual">
              {REASONS.map((r) => (
                <option key={r} value={r}>
                  {REASON_LABEL[r]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Expires (optional)
            <input name="expires" type="date" />
          </label>
          <ErrorText error={problem} />
          <button type="submit" disabled={action.busy}>
            Suppress
          </button>
        </form>
      </Card>
      <Card title="Import CSV">
        <p class="muted">One entry per line: address or domain, then optionally reason, source and expiry.</p>
        <form class="form" onSubmit={upload}>
          <label>
            CSV file
            <input name="file" type="file" accept=".csv,text/csv" required />
          </label>
          <button type="submit" disabled={action.busy}>
            Import
          </button>
        </form>
      </Card>
    </Page>
  )
}
