import type { JSX } from 'preact'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Tenants(): JSX.Element {
  const { session, notify } = useApp()
  const list = useLoad(() => session.directory.tenants(), [])
  const action = useAction()
  const submit = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const id = (f.id ?? '').trim().toLowerCase()
    void action.run(async () => {
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id)) throw new Error('The id is lower-case letters, digits and dashes.')
      await session.directory.putTenant({ id, name: f.name?.trim() || id })
      form.reset()
      notify(`Saved tenant ${id}`)
      list.reload()
    })
  }
  return (
    <Page title="Tenants">
      <p class="muted">
        A tenant groups domains and accounts; its tenant admins manage only those. Assign domains and accounts to a
        tenant from their pages.
      </p>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="tenants" />
      ) : list.data.length === 0 ? (
        <EmptyState icon="tenants" title="No tenants." />
      ) : (
        <Table label="Tenants">
          <thead>
            <tr>
              <th scope="col">Id</th>
              <th scope="col">Name</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((t) => (
              <tr key={t.id}>
                <th scope="row" class="mono">
                  {t.id}
                </th>
                <td>{t.name}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Delete"
                      confirm={`Delete tenant ${t.id}?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.directory.deleteTenant(t.id)
                          notify(`Deleted tenant ${t.id}`)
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
      <Card title="Add or rename a tenant">
        <form class="form" onSubmit={submit}>
          <label>
            Tenant id
            <input name="id" required autocomplete="off" />
          </label>
          <label>
            Name
            <input name="name" autocomplete="off" />
          </label>
          <button class="primary" type="submit" disabled={action.busy}>
            Save tenant
          </button>
        </form>
      </Card>
    </Page>
  )
}
