import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime } from '../../src/admin-ui/format.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import {
  importSummary,
  REASONS,
  type SuppressionEntry,
  type SuppressionReason,
} from '../../src/admin-ui/suppression.ts'
import { adminSuppression } from '../../src/admin-ui/suppression.i18n.ts'
import { saveFile } from '../shared/save-file.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const REASON_LABEL = {
  bounce: 'reason.bounce',
  complaint: 'reason.complaint',
  unsubscribe: 'reason.unsubscribe',
  manual: 'reason.manual',
} as const satisfies Readonly<Record<SuppressionReason, string>>

export function Suppression(): JSX.Element {
  const t = useT(adminSuppression)
  const title = useT(adminNav)('section.suppression')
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
  const [invalidLines, setInvalidLines] = useState<readonly string[]>([])
  if (list.data === undefined)
    return (
      <Page title={title}>{list.error ? <ErrorText error={list.error} /> : <Loading message={t('loading')} />}</Page>
    )
  if (list.data === null)
    return (
      <Page title={title}>
        <EmptyState icon="suppression" title={t('off')} />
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
    setProblem(target.includes('.') ? null : t('add.problem'))
    if (!target.includes('.')) return
    void action.run(async () => {
      await session.suppression.add(filter.tenant, {
        target,
        reason: (f.reason || 'manual') as SuppressionReason,
        ...(f.expires ? { expires: new Date(f.expires).toISOString() } : {}),
      })
      form.reset()
      notify(t('added', { target }))
      list.reload()
    })
  }
  const upload = (e: Event) => {
    e.preventDefault()
    const form = e.currentTarget as HTMLFormElement
    const file = (form.elements.namedItem('file') as HTMLInputElement).files?.[0]
    if (!file) return
    setInvalidLines([])
    void action.run(async () => {
      const result = await session.suppression.import(filter.tenant, await file.text())
      form.reset()
      notify(importSummary(result))
      setInvalidLines(result.invalid.map((i) => t('import.line', { line: i.line, error: i.error })))
      list.reload()
    })
  }
  const download = () =>
    action.run(async () => {
      const csv = await session.api.text(session.suppression.exportPath(filter.tenant))
      saveFile(new Blob([csv], { type: 'text/csv' }), `suppression${filter.tenant ? `-${filter.tenant}` : ''}.csv`)
    })
  return (
    <Page
      title={title}
      actions={
        <button type="button" class="ghost small" onClick={download} disabled={action.busy}>
          {t('export')}
        </button>
      }
    >
      <p class="muted">{t('intro')}</p>
      <search aria-label={t('filter.label')}>
        <form class="toolbar" onSubmit={apply}>
          <label>
            {t('filter.tenant')}
            <input
              name="tenant"
              autocomplete="off"
              placeholder={t('filter.tenant.placeholder')}
              defaultValue={filter.tenant}
            />
          </label>
          <label>
            {t('field.reason')}
            <select name="reason" defaultValue={filter.reason}>
              <option value="">{t('reason.any')}</option>
              {REASONS.map((r) => (
                <option key={r} value={r}>
                  {t(REASON_LABEL[r])}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('filter.search')}
            <input name="search" autocomplete="off" defaultValue={filter.search} />
          </label>
          <button type="submit">{t('filter.show')}</button>
        </form>
      </search>
      <ErrorText error={list.error ?? action.error} />
      {entries.length === 0 ? (
        <EmptyState icon="suppression" title={t('empty')} />
      ) : (
        <Table label={t('table')}>
          <thead>
            <tr>
              <th scope="col">{t('field.target')}</th>
              <th scope="col">{t('field.reason')}</th>
              <th scope="col">{t('col.source')}</th>
              <th scope="col">{t('col.added')}</th>
              <th scope="col">{t('col.expires')}</th>
              <th scope="col">{t('col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((s) => (
              <tr key={s.target}>
                <th scope="row" class="mono">
                  {s.target}
                </th>
                <td>{t(REASON_LABEL[s.reason])}</td>
                <td>{s.source}</td>
                <td class="tnum">{formatTime(s.created)}</td>
                <td class="tnum">{s.expires === null ? t('expires.never') : formatTime(s.expires)}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('remove')}
                      class="small"
                      confirm={t('remove.confirm', { target: s.target })}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.suppression.remove(filter.tenant, s.target)
                          notify(t('removed', { target: s.target }))
                          list.reload()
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
      {next ? (
        <button type="button" class="ghost" onClick={loadMore} disabled={action.busy}>
          {t('more')}
        </button>
      ) : null}
      <Card title={t('add.title')}>
        <form class="form" onSubmit={add}>
          <label>
            {t('field.target')}
            <input name="target" required autocomplete="off" placeholder={t('add.target.placeholder')} />
          </label>
          <label>
            {t('field.reason')}
            <select name="reason" defaultValue="manual">
              {REASONS.map((r) => (
                <option key={r} value={r}>
                  {t(REASON_LABEL[r])}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('add.expires')}
            <input name="expires" type="date" />
          </label>
          <ErrorText error={problem} />
          <button type="submit" disabled={action.busy}>
            {t('add.submit')}
          </button>
        </form>
      </Card>
      <Card title={t('import.title')}>
        <p class="muted">{t('import.help')}</p>
        <form class="form" onSubmit={upload}>
          <label>
            {t('import.file')}
            <input name="file" type="file" accept=".csv,text/csv" required />
          </label>
          {invalidLines.length ? (
            <div class="error" role="alert">
              {invalidLines.map((line) => (
                <div key={line}>{line}</div>
              ))}
            </div>
          ) : null}
          <button type="submit" disabled={action.busy}>
            {t('import.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}
