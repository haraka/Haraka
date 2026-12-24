import type { JSX } from 'preact'
import type { OAuthGrant } from '../../src/admin-ui/directory.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { adminConnected } from './connected.i18n.ts'
import { useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Card, ConfirmButton, EmptyState, ErrorText, Table } from './widgets.tsx'

/** Applications (AI assistants over MCP) allowed through OAuth; disconnecting one ends its access at once. */
export function ConnectedApps({
  list,
  revoke,
}: {
  list: () => Promise<readonly OAuthGrant[]>
  revoke: (id: string) => Promise<void>
}): JSX.Element {
  const { notify } = useApp()
  const t = useT(adminConnected)
  const grants = useLoad(list, [])
  const action = useAction()
  const apps = grants.data ?? []
  return (
    <Card title={t('title')}>
      <p class="muted">{t('intro')}</p>
      <ErrorText error={grants.error ?? action.error} />
      {apps.length === 0 ? (
        <EmptyState icon="key" inline title={t('empty')} />
      ) : (
        <Table label={t('title')}>
          <thead>
            <tr>
              <th scope="col">{t('col.app')}</th>
              <th scope="col">{t('col.access')}</th>
              <th scope="col">{t('col.connected')}</th>
              <th scope="col">{t('col.lastUsed')}</th>
              <th scope="col">{t('col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {apps.map((g) => (
              <tr key={g.id} data-grant={g.id}>
                <th scope="row">{g.client}</th>
                <td>
                  <span class="mono">{g.scopes.join(', ')}</span>
                  {g.historyDays === undefined ? null : (
                    <div class="muted">{t('history', { count: g.historyDays })}</div>
                  )}
                </td>
                <td class="tnum">{formatTime(g.createdAt)}</td>
                <td class="tnum">{formatTime(g.lastUsedAt)}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('disconnect')}
                      confirm={t('disconnect.confirm', { client: g.client })}
                      onConfirm={() =>
                        action.run(async () => {
                          await revoke(g.id)
                          notify(t('disconnected', { client: g.client }))
                          grants.reload()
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
    </Card>
  )
}
