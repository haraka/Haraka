import type { JSX } from 'preact'
import { formatTime } from '../../src/admin-ui/format.ts'
import { domainName } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Badge, Card, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Certificates(): JSX.Element {
  const { session, notify, reloadStatus } = useApp()
  const list = useLoad(() => session.onboard.certificates(), [])
  const action = useAction()
  const order = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const names = (formValues(e).names ?? '').split(/[\s,]+/).filter(Boolean)
    void action.run(async () => {
      const bad = names.filter((n) => domainName(n) === null)
      if (names.length === 0 || bad.length) throw new Error(`Not host names: ${bad.join(', ') || '(none given)'}`)
      const o = await session.onboard.orderCertificate(names)
      form.reset()
      notify(`Ordered a certificate for ${o.names.join(', ')}`)
      list.reload()
      reloadStatus()
    })
  }
  const refresh = (id: string) =>
    action.run(async () => {
      await session.onboard.order(id)
      list.reload()
      reloadStatus()
    })
  return (
    <Page title="Certificates">
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="certificates" />
      ) : (
        <>
          <Card title="Installed">
            {list.data.certificates.length === 0 ? (
              <EmptyState
                icon="certificates"
                inline
                title="No certificates issued through the admin API."
                detail="Listeners use the files in tls.ini."
              />
            ) : (
              <Table label="Certificates">
                <thead>
                  <tr>
                    <th scope="col">Names</th>
                    <th scope="col">Expires</th>
                    <th scope="col">Issuer</th>
                    <th scope="col">Source</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.certificates.map((c) => (
                    <tr key={c.names.join(',')}>
                      <th scope="row" class="mono">
                        {c.names.join(', ')}
                      </th>
                      <td class="tnum">{formatTime(c.notAfter)}</td>
                      <td>{c.issuer}</td>
                      <td>
                        <Badge kind="muted">{c.source}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
          <Card title="ACME orders">
            {list.data.orders.length === 0 ? (
              <EmptyState icon="certificates" inline title="No orders." />
            ) : (
              <Table label="ACME orders">
                <thead>
                  <tr>
                    <th scope="col">Names</th>
                    <th scope="col">Status</th>
                    <th scope="col">Created</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.orders.map((o) => (
                    <tr key={o.id}>
                      <th scope="row" class="mono">
                        {o.names.join(', ')}
                      </th>
                      <td>
                        <Badge kind={o.status === 'valid' ? 'ok' : o.status === 'invalid' ? 'error' : 'warn'}>
                          {o.status}
                        </Badge>{' '}
                        {o.error ?? ''}
                      </td>
                      <td class="tnum">{formatTime(o.createdAt)}</td>
                      <td>
                        <div class="actions">
                          <button type="button" class="small" onClick={() => refresh(o.id)}>
                            Refresh
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        </>
      )}
      <Card title="Order a certificate (ACME HTTP-01)">
        <form class="form" onSubmit={order}>
          <label>
            Host names (space or comma separated)
            <input name="names" required autocomplete="off" placeholder="mail.example.com mta-sts.example.com" />
          </label>
          <button class="primary" type="submit" disabled={action.busy}>
            Order certificate
          </button>
        </form>
      </Card>
    </Page>
  )
}
