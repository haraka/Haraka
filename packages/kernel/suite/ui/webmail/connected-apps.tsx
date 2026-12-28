import type { JSX } from 'preact'
import { useEffect, useMemo, useState } from 'preact/hooks'
import { type Grant, GrantsClient, grantDates, scopeWords } from '../../src/webmail/grants.ts'
import { appsText } from '../../src/webmail/grants.i18n.ts'
import { AccountHint } from './account-hint.tsx'
import { askConfirm } from './dialogs.tsx'
import { useApp } from './hooks.ts'
import { useT } from './i18n.tsx'

/** Settings → Connected apps: OAuth clients (MCP apps and others) with access to the account, and Disconnect. */
export function ConnectedApps(): JSX.Element {
  const { auth, model } = useApp()
  const t = useT(appsText)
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
    const sure = await askConfirm({
      title: t('confirm.title', { client: g.client }),
      message: t('confirm.message'),
      confirm: t('disconnect'),
      danger: true,
    })
    if (!sure) return
    try {
      await client.revoke(g.id)
      model.notify(t('disconnected', { client: g.client }))
    } catch (err) {
      model.notify((err as Error).message, true)
    }
    load()
  }
  return (
    <div>
      <h2>{t('title')}</h2>
      <p class="muted">{t('intro')}</p>
      <AccountHint />
      {grants === undefined ? <p class="muted">{t('loading')}</p> : null}
      {grants === null ? <p>{t('unavailable')}</p> : null}
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      {grants?.length === 0 && !error ? <p class="muted">{t('none')}</p> : null}
      <ul class="grant-list">
        {(grants ?? []).map((g) => (
          <li key={g.id} class="card" aria-label={g.client}>
            <div class="grant-head">
              <h3>{g.client}</h3>
              <button type="button" class="danger" onClick={() => disconnect(g)}>
                {t('disconnect')}
              </button>
            </div>
            <ul class="grant-scopes" aria-label={t('access')}>
              {scopeWords(g.scopes).map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
            {g.historyDays === undefined ? null : (
              <span class="muted small">{t('grant.limit', { count: g.historyDays })}</span>
            )}
            <span class="muted small">{grantDates(g, Date.now())}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
