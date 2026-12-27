import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { adminNav } from '../../src/admin-ui/nav.i18n.ts'
import { adminOperations } from '../../src/admin-ui/operations.i18n.ts'
import { banTarget, parseDuration } from '../../src/admin-ui/validate.ts'
import { adminBans } from './bans.i18n.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Bans(): JSX.Element {
  const { session, now, notify } = useApp()
  const t = useT(adminBans)
  const ops = useT(adminOperations)
  const nav = useT(adminNav)
  const list = useLoad(() => session.bans.list(), [])
  const action = useAction()
  const banning = useAction()
  const unlock = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const ban = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const target = banTarget(f.target ?? '')
    const seconds = parseDuration(f.duration ?? '')
    const p = target === null ? t('problem.target') : seconds === null ? t('problem.duration') : null
    setProblem(p)
    if (p || target === null || seconds === null) return
    void banning.run(async () => {
      await session.bans.ban(target, seconds, f.reason?.trim() || 'admin')
      form.reset()
      notify(t('banned', { target }))
      list.reload()
    })
  }
  const doUnlock = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const username = (formValues(e).username ?? '').trim()
    void unlock.run(async () => {
      await session.bans.unlock(username)
      form.reset()
      notify(t('unlocked', { username }))
    })
  }
  const at = now()
  return (
    <Page title={nav('section.bans')}>
      <p class="muted">{t('intro')}</p>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading message={t('loading')} />
      ) : list.data.length === 0 ? (
        <EmptyState icon="bans" title={t('empty')} />
      ) : (
        <Table label={t('table.label')}>
          <thead>
            <tr>
              <th scope="col">{t('col.target')}</th>
              <th scope="col">{t('col.until')}</th>
              <th scope="col">{ops('reason')}</th>
              <th scope="col">{ops('actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((b) => (
              <tr key={b.target}>
                <th scope="row" class="mono">
                  {b.target}
                </th>
                <td class="tnum">
                  {formatTime(b.until)} <span class="muted">({relativeTime(b.until, at)})</span>
                </td>
                <td>{b.reason}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label={t('unban')}
                      class="small"
                      confirm={t('unban.confirm', { target: b.target })}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.bans.unban(b.target)
                          notify(t('unbanned', { target: b.target }))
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
      <Card title={t('ban.title')}>
        <form class="form" onSubmit={ban}>
          <label>
            {t('ban.target')}
            <input name="target" required autocomplete="off" placeholder={t('ban.targetPlaceholder')} />
          </label>
          <label>
            {t('ban.duration')}
            <input name="duration" required defaultValue="1h" />
          </label>
          <label>
            {ops('reason')}
            <input name="reason" autocomplete="off" />
          </label>
          <ErrorText error={problem ?? banning.error} />
          <button class="danger" type="submit" disabled={banning.busy}>
            {t('ban.submit')}
          </button>
        </form>
      </Card>
      <Card title={t('unlock.title')}>
        <p class="muted">{t('unlock.intro')}</p>
        <form class="form" onSubmit={doUnlock}>
          <label>
            {t('unlock.username')}
            <input name="username" required autocomplete="off" />
          </label>
          <ErrorText error={unlock.error} />
          <button type="submit" disabled={unlock.busy}>
            {t('unlock.submit')}
          </button>
        </form>
      </Card>
    </Page>
  )
}
