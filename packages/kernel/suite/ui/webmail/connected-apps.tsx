import type { JSX } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { type Grant, GrantsClient, lastUsed, scopeWords } from '../../src/webmail/grants.ts'
import { useApp } from './hooks.ts'

const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric' })

/** Settings → Connected apps: OAuth clients (MCP apps and others) with access to the account, and Disconnect. */
export function ConnectedApps(): JSX.Element {
  const { auth, model } = useApp()
  const client = useMemo(() => new GrantsClient({ headers: auth.headers }), [auth])
  const [grants, setGrants] = useState<Grant[] | null | undefined>(undefined)
  const [error, setError] = useState('')
  const load = (): void => {
    client.list().then(setGrants, (err: Error) => {
      setGrants([])
      setError(err.message)
    })
  }
  useEffect(load, [client])
  const disconnect = async (g: Grant): Promise<void> => {
    if (!window.confirm(`Disconnect ${g.client}? It will lose access to your account at once.`)) return
    try {
      await client.revoke(g.id)
      model.notify(`${g.client} disconnected`)
    } catch (err) {
      model.notify((err as Error).message, true)
    }
    load()
  }
  return (
    <div>
      <h2>Connected apps</h2>
      <p class="muted">
        Apps you have allowed to use your account, such as AI assistants. Disconnect any you no longer use.
      </p>
      {grants === undefined ? <p class="muted">Loading…</p> : null}
      {grants === null ? <p>This server does not offer connected apps.</p> : null}
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      {grants?.length === 0 && !error ? <p class="muted">No apps are connected.</p> : null}
      <ul class="grant-list">
        {(grants ?? []).map((g) => (
          <li key={g.id} class="card" aria-label={g.client}>
            <div class="grant-head">
              <h3>{g.client}</h3>
              <button type="button" class="danger" onClick={() => disconnect(g)}>
                Disconnect
              </button>
            </div>
            <ul class="grant-scopes" aria-label="Access">
              {scopeWords(g.scopes).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            {g.historyDays === undefined ? null : (
              <span class="muted small">Limited to the last {g.historyDays} days of mail.</span>
            )}
            <span class="muted small">
              Connected {dateFmt.format(Date.parse(g.createdAt))} · last used {lastUsed(g.lastUsedAt, Date.now())}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}
