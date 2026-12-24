import type { JSX } from 'preact'
import { formatTime } from '../../src/admin-ui/format.ts'
import { domainName } from '../../src/admin-ui/validate.ts'
import { adminCertificates } from './certificates.i18n.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Badge, Card, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

const SOURCE = { acme: 'source.acme', file: 'source.file' } as const
const ORDER = {
  pending: 'order.pending',
  ready: 'order.ready',
  valid: 'order.valid',
  invalid: 'order.invalid',
} as const

const hostList = (names: readonly string[]): string => names.join(', ')

export function Certificates(): JSX.Element {
  const t = useT(adminCertificates)
  const { session, notify, reloadStatus } = useApp()
  const list = useLoad(() => session.onboard.certificates(), [])
  const action = useAction()
  const order = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const names = (formValues(e).names ?? '').split(/[\s,]+/).filter(Boolean)
    void action.run(async () => {
      const bad = names.filter((n) => domainName(n) === null)
      if (names.length === 0 || bad.length)
        throw new Error(t('form.notHosts', { names: bad.length ? hostList(bad) : t('form.noneGiven') }))
      const o = await session.onboard.orderCertificate(names)
      form.reset()
      notify(t('form.ordered', { names: hostList(o.names) }))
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
    <Page title={t('title')}>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('loading')} />
      ) : (
        <>
          <Card title={t('installed')}>
            {list.data.certificates.length === 0 ? (
              <EmptyState
                icon="certificates"
                inline
                title={t('installed.empty')}
                detail={t('installed.empty.detail')}
              />
            ) : (
              <Table label={t('table.certificates')}>
                <thead>
                  <tr>
                    <th scope="col">{t('col.names')}</th>
                    <th scope="col">{t('col.expires')}</th>
                    <th scope="col">{t('col.issuer')}</th>
                    <th scope="col">{t('col.source')}</th>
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
                        <Badge kind="muted">{t(SOURCE[c.source])}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
          <Card title={t('orders')}>
            {list.data.orders.length === 0 ? (
              <EmptyState icon="certificates" inline title={t('orders.empty')} />
            ) : (
              <Table label={t('orders')}>
                <thead>
                  <tr>
                    <th scope="col">{t('col.names')}</th>
                    <th scope="col">{t('col.status')}</th>
                    <th scope="col">{t('col.created')}</th>
                    <th scope="col">{t('col.actions')}</th>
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
                          {t(ORDER[o.status])}
                        </Badge>{' '}
                        {o.error ?? ''}
                      </td>
                      <td class="tnum">{formatTime(o.createdAt)}</td>
                      <td>
                        <div class="actions">
                          <button type="button" class="small" onClick={() => refresh(o.id)}>
                            {t('order.refresh')}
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
      <Card title={t('form.title')}>
        <form class="form" onSubmit={order}>
          <label>
            {t('form.names')}
            <input name="names" required autocomplete="off" placeholder="mail.example.com mta-sts.example.com" />
          </label>
          <button class="primary" type="submit" disabled={action.busy}>
            {t('form.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}
