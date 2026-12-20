import type { JSX } from 'preact'
import type { OAuthGrant } from '../../src/admin-ui/directory.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { useAction, useApp, useLoad } from './hooks.ts'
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
  const grants = useLoad(list, [])
  const action = useAction()
  const apps = grants.data ?? []
  return (
    <Card title="Connected apps">
      <p class="muted">AI assistants and other apps you allowed to use your mail through MCP.</p>
      <ErrorText error={grants.error ?? action.error} />
      {apps.length === 0 ? (
        <EmptyState icon="key" inline title="No connected apps." />
      ) : (
        <Table label="Connected apps">
          <thead>
            <tr>
              <th scope="col">App</th>
              <th scope="col">Access</th>
              <th scope="col">Connected</th>
              <th scope="col">Last used</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {apps.map((g) => (
              <tr key={g.id} data-grant={g.id}>
                <th scope="row">{g.client}</th>
                <td>
                  <span class="mono">{g.scopes.join(', ')}</span>
                  {g.historyDays === undefined ? null : (
                    <div class="muted">limited to the last {g.historyDays} days</div>
                  )}
                </td>
                <td class="tnum">{formatTime(g.createdAt)}</td>
                <td class="tnum">{formatTime(g.lastUsedAt)}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Disconnect"
                      confirm={`Disconnect ${g.client}? It loses access at once.`}
                      onConfirm={() =>
                        action.run(async () => {
                          await revoke(g.id)
                          notify(`Disconnected ${g.client}`)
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
