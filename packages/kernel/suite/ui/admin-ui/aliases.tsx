import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { addressList, emailAddress } from '../../src/admin-ui/validate.ts'
import { adminDirectory } from './directory.i18n.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Aliases(): JSX.Element {
  const { session, notify } = useApp()
  const t = useT(adminDirectory)
  const [domain, setDomain] = useState('')
  const domains = useLoad(() => session.directory.domains(), [])
  const list = useLoad(() => session.directory.aliases(domain || undefined), [domain])
  const action = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const address = emailAddress(f.address ?? '')
    const targets = addressList(f.targets ?? '')
    const p =
      address === null
        ? t('aliases.problem.address')
        : targets.bad.length
          ? t('aliases.problem.targets', { targets: targets.bad.join(', ') })
          : targets.ok.length === 0
            ? t('aliases.problem.none')
            : null
    setProblem(p)
    if (p || address === null) return
    void action.run(async () => {
      await session.directory.putAlias(address, targets.ok)
      form.reset()
      notify(t('aliases.saved', { address }))
      list.reload()
    })
  }
  return (
    <Page title={t('aliases.title')}>
      <div class="toolbar">
        <label>
          {t('aliases.domain')}
          <select value={domain} onChange={(e) => setDomain((e.currentTarget as HTMLSelectElement).value)}>
            <option value="">{t('aliases.allDomains')}</option>
            {(domains.data ?? []).map((d) => (
              <option key={d.name} value={d.name}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('aliases.loading')} />
      ) : list.data.length === 0 ? (
        <EmptyState icon="aliases" title={t('aliases.empty')} />
      ) : (
        <Table label={t('aliases.title')}>
          <thead>
            <tr>
              <th scope="col">{t('aliases.col.alias')}</th>
              <th scope="col">{t('aliases.col.targets')}</th>
              <th scope="col">{t('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((a) => (
              <tr key={a.address}>
                <th scope="row" class="mono">
                  {a.address}
                </th>
                <td class="mono break">{a.targets.join(', ')}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('delete')}
                      confirm={t('aliases.delete.confirm', { address: a.address })}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.directory.deleteAlias(a.address)
                          notify(t('aliases.deleted', { address: a.address }))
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
      <Card title={t('aliases.form.title')}>
        <form class="form" onSubmit={submit}>
          <label>
            {t('aliases.form.address')}
            <input name="address" type="email" required autocomplete="off" />
          </label>
          <label>
            {t('aliases.form.targets')}
            <textarea name="targets" rows={3} required />
          </label>
          <ErrorText error={problem} />
          <button class="primary" type="submit" disabled={action.busy}>
            {t('aliases.form.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}
