import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { addressList, emailAddress } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Aliases(): JSX.Element {
  const { session, notify } = useApp()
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
        ? 'The alias is not a valid email address.'
        : targets.bad.length
          ? `Not valid targets: ${targets.bad.join(', ')}`
          : targets.ok.length === 0
            ? 'Give at least one target address.'
            : null
    setProblem(p)
    if (p || address === null) return
    void action.run(async () => {
      await session.directory.putAlias(address, targets.ok)
      form.reset()
      notify(`Saved alias ${address}`)
      list.reload()
    })
  }
  return (
    <Page title="Aliases">
      <div class="toolbar">
        <label>
          Domain
          <select value={domain} onChange={(e) => setDomain((e.currentTarget as HTMLSelectElement).value)}>
            <option value="">All</option>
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
        <Loading what="aliases" />
      ) : list.data.length === 0 ? (
        <EmptyState icon="aliases" title="No aliases." />
      ) : (
        <Table label="Aliases">
          <thead>
            <tr>
              <th scope="col">Alias</th>
              <th scope="col">Delivers to</th>
              <th scope="col">Actions</th>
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
                      label="Delete"
                      confirm={`Delete alias ${a.address}?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.directory.deleteAlias(a.address)
                          notify(`Deleted alias ${a.address}`)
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
      <Card title="Add or change an alias">
        <form class="form" onSubmit={submit}>
          <label>
            Alias address
            <input name="address" type="email" required autocomplete="off" />
          </label>
          <label>
            Targets (addresses, one per line or comma-separated)
            <textarea name="targets" rows={3} required />
          </label>
          <ErrorText error={problem} />
          <button class="primary" type="submit" disabled={action.busy}>
            Save alias
          </button>
        </form>
      </Card>
    </Page>
  )
}
