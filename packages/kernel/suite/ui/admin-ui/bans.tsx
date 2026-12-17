import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import { formatTime, relativeTime } from '../../src/admin-ui/format.ts'
import { banTarget, parseDuration } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Page, Table } from './widgets.tsx'

export function Bans(): JSX.Element {
  const { session, now, notify } = useApp()
  const list = useLoad(() => session.bans.list(), [])
  const action = useAction()
  const unlock = useAction()
  const [problem, setProblem] = useState<string | null>(null)
  const ban = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const f = formValues(e)
    const target = banTarget(f.target ?? '')
    const seconds = parseDuration(f.duration ?? '')
    const p =
      target === null
        ? 'Enter an IPv4 or IPv6 address, or a CIDR range such as 192.0.2.0/24.'
        : seconds === null
          ? 'Enter a duration such as 15m, 2h or 7d.'
          : null
    setProblem(p)
    if (p || target === null || seconds === null) return
    void action.run(async () => {
      await session.bans.ban(target, seconds, f.reason?.trim() || 'admin')
      form.reset()
      notify(`Banned ${target}`)
      list.reload()
    })
  }
  const doUnlock = (e: Event) => {
    const form = e.currentTarget as HTMLFormElement
    const username = (formValues(e).username ?? '').trim()
    void unlock.run(async () => {
      await session.bans.unlock(username)
      form.reset()
      notify(`Unlocked ${username}`)
    })
  }
  const t = now()
  return (
    <Page title="Bans">
      <p class="muted">
        Addresses are banned automatically after repeated failed sign-ins (ban.ini). IPv6 bans cover the /64.
      </p>
      <ErrorText error={list.error ?? action.error} />
      {list.data === undefined ? (
        <Loading what="bans" />
      ) : list.data.length === 0 ? (
        <EmptyState icon="bans" title="No active bans." />
      ) : (
        <Table label="Active bans">
          <thead>
            <tr>
              <th scope="col">Address or range</th>
              <th scope="col">Until</th>
              <th scope="col">Reason</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.data.map((b) => (
              <tr key={b.target}>
                <th scope="row" class="mono">
                  {b.target}
                </th>
                <td class="tnum">
                  {formatTime(b.until)} <span class="muted">({relativeTime(b.until, t)})</span>
                </td>
                <td>{b.reason}</td>
                <td>
                  <div class="actions">
                    <ConfirmButton
                      label="Unban"
                      class="small"
                      confirm={`Lift the ban on ${b.target}?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.bans.unban(b.target)
                          notify(`Unbanned ${b.target}`)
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
      <Card title="Ban an address">
        <form class="form" onSubmit={ban}>
          <label>
            Address or CIDR range
            <input name="target" required autocomplete="off" placeholder="192.0.2.1 or 2001:db8::/48" />
          </label>
          <label>
            Duration
            <input name="duration" required defaultValue="1h" />
          </label>
          <label>
            Reason
            <input name="reason" autocomplete="off" />
          </label>
          <ErrorText error={problem} />
          <button class="danger" type="submit" disabled={action.busy}>
            Ban
          </button>
        </form>
      </Card>
      <Card title="Unlock an account">
        <p class="muted">An account is locked after too many failed sign-ins (ban.ini account_threshold).</p>
        <form class="form" onSubmit={doUnlock}>
          <label>
            Username
            <input name="username" required autocomplete="off" />
          </label>
          <ErrorText error={unlock.error} />
          <button type="submit" disabled={unlock.busy}>
            Unlock
          </button>
        </form>
      </Card>
    </Page>
  )
}
