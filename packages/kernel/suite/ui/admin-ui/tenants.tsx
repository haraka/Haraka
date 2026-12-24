import type { JSX } from 'preact'
import { adminDirectory } from './directory.i18n.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Tenants(): JSX.Element {
  const { session, notify } = useApp()
  const t = useT(adminDirectory)
  const list = useLoad(() => session.directory.tenants(), [])
  const action = useAction()
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const id = (f.id ?? '').trim().toLowerCase()
    void action.run(async () => {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error(t('tenants.problem.id'))
      await session.directory.putTenant({ id, name: f.name?.trim() || id })
      form.reset()
      notify(t('tenants.saved', { id }))
      list.reload()
    })
  }
  return (
    <Page title={t('tenants.title')}>
      <p class="muted">{t('tenants.intro')}</p>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('tenants.loading')} />
      ) : list.data.length === 0 ? (
        <EmptyState icon="tenants" title={t('tenants.empty')} />
      ) : (
        <Table label={t('tenants.title')}>
          <thead>
            <tr>
              <th scope="col">{t('tenants.col.id')}</th>
              <th scope="col">{t('tenants.col.name')}</th>
              <th scope="col">{t('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((tenant) => (
              <tr key={tenant.id}>
                <th scope="row" class="mono">
                  {tenant.id}
                </th>
                <td>{tenant.name}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('delete')}
                      confirm={t('tenants.delete.confirm', { id: tenant.id })}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.directory.deleteTenant(tenant.id)
                          notify(t('tenants.deleted', { id: tenant.id }))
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
      <Card title={t('tenants.form.title')}>
        <form class="form" onSubmit={submit}>
          <label>
            {t('tenants.form.id')}
            <input name="id" required autocomplete="off" />
          </label>
          <label>
            {t('tenants.form.name')}
            <input name="name" autocomplete="off" />
          </label>
          <button class="primary" type="submit" disabled={action.busy}>
            {t('tenants.form.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}
