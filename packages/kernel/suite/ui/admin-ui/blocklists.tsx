import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  type AddressBlocklists,
  answerText,
  blocklistAlerts,
  blocklistsByAddress,
  skipReasonText,
  usesSpamhausWithoutKey,
} from '../../src/admin-ui/blocklists.ts'
import { adminBlocklists } from '../../src/admin-ui/blocklists.i18n.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import { onboard } from '../../src/admin-ui/onboard.i18n.ts'
import { type BlocklistRow, type BlocklistStatus, type MuteDays, onboardText } from '../../src/admin-ui/onboard.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { useAction, useApp, useLoad } from './hooks.ts'
import { Trans, useT } from './i18n.tsx'
import { Badge, Card, ErrorText, Loading, Table } from './widgets.tsx'

const SHOWN = 6

const MUTES = [
  { days: 1, label: 'mute.1' },
  { days: 7, label: 'mute.7' },
  { days: 30, label: 'mute.30' },
] as const satisfies readonly { days: MuteDays; label: string }[]

/**
 * On every page of an operator while a sending address is listed on a blocklist and not muted: red, each line naming
 * the list, its answer and where to ask for removal.
 */
export function BlocklistBanner({ status }: { status: BlocklistStatus }): JSX.Element | null {
  const t = useT(adminBlocklists)
  const o = useT(onboard)
  const listed = blocklistAlerts(status)
  if (listed.length === 0) return null
  const addresses = new Set(listed.map((r) => r.address)).size
  return (
    <aside class="dns-banner dns-banner-error" aria-label={t('banner.label')}>
      <p class="dns-banner-head">
        <strong>{t('banner.head', { count: addresses })}</strong>{' '}
        <a class="dns-banner-link" href={formatRoute({ view: 'domains' })}>
          {t('banner.see')}
        </a>
      </p>
      <ul>
        {listed.slice(0, SHOWN).map((r) => (
          <li key={`${r.address} ${r.list}`} class="dns-banner-item" data-address={r.address} data-list={r.list}>
            <Trans
              ns={adminBlocklists}
              k="banner.item"
              slots={{
                address: <strong class="mono">{r.address}</strong>,
                list: <strong class="mono">{r.list}</strong>,
              }}
            />
            <span class="dns-banner-msg">{answerText(r, o)}</span>
            {r.delist ? (
              <>
                {' '}
                <a class="dns-banner-link" href={r.delist} target="_blank" rel="noopener noreferrer">
                  {t('banner.removal')}
                </a>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {listed.length > SHOWN ? (
        <p class="dns-banner-more">{t('banner.more', { count: listed.length - SHOWN })}</p>
      ) : null}
    </aside>
  )
}

function StatusBadge({ r }: { r: BlocklistRow }): JSX.Element {
  const t = useT(adminBlocklists)
  if (r.status === 'listed' && r.mutedUntil !== null)
    return <Badge kind="muted">{t('status.muted', { time: formatTime(r.mutedUntil) })}</Badge>
  if (r.status === 'listed') return <Badge kind="error">{t('status.listed')}</Badge>
  return <Badge kind="warn">{t('status.unknown')}</Badge>
}

function Row({
  r,
  first,
  busy,
  onMute,
  onUnmute,
}: {
  r: BlocklistRow
  first: AddressBlocklists | null
  busy: boolean
  onMute: (r: BlocklistRow, days: MuteDays) => void
  onUnmute: (r: BlocklistRow) => void
}): JSX.Element {
  const t = useT(adminBlocklists)
  const o = useT(onboard)
  return (
    <tr data-address={r.address} data-list={r.list} data-status={r.status}>
      {first ? (
        <th scope="rowgroup" rowSpan={first.rows.length}>
          <span class="mono">{r.address}</span>
          <div class="muted small-text">{first.clean ? t('row.clean', { count: first.clean }) : null}</div>
        </th>
      ) : null}
      <td class="mono">{r.list}</td>
      <td>
        <StatusBadge r={r} />
        {r.listedSince ? (
          <div class="muted small-text">{t('row.since', { time: formatTime(r.listedSince) })}</div>
        ) : null}
      </td>
      <td class="break">
        {r.status === 'listed' ? answerText(r, o) : null}
        {r.unchecked ? (
          <div class="muted small-text">
            {t('row.latest', { reason: onboardText(r.uncheckedText, r.unchecked, o) })}
          </div>
        ) : null}
        {r.status === 'listed' && r.delist ? (
          <div>
            <a href={r.delist} target="_blank" rel="noopener noreferrer">
              {t('banner.removal')}
            </a>
          </div>
        ) : null}
      </td>
      <td>
        <div class="actions">
          {r.status !== 'listed' ? null : r.mutedUntil !== null ? (
            <button type="button" class="small" disabled={busy} onClick={() => onUnmute(r)}>
              {t('row.unmute')}
            </button>
          ) : (
            <select
              class="small"
              aria-label={t('row.mute.label', { address: r.address, list: r.list })}
              disabled={busy}
              value=""
              onChange={(e) => {
                const days = Number((e.currentTarget as HTMLSelectElement).value) as MuteDays
                if (days) onMute(r, days)
              }}
            >
              <option value="">{t('row.mute.choose')}</option>
              {MUTES.map((m) => (
                <option key={m.days} value={m.days}>
                  {t(m.label)}
                </option>
              ))}
            </select>
          )}
        </div>
      </td>
    </tr>
  )
}

/** The Domains page's card for operators: the server's own sending addresses on the DNS blocklists. */
export function BlocklistsCard(): JSX.Element {
  const t = useT(adminBlocklists)
  const { session, notify, reloadStatus } = useApp()
  const loaded = useLoad(() => session.onboard.blocklists(), [])
  const [fresh, setFresh] = useState<BlocklistStatus | null>(null)
  const action = useAction()
  const status = fresh ?? loaded.data
  const show = (s: BlocklistStatus) => {
    setFresh(s)
    reloadStatus()
  }
  const check = () =>
    action.run(async () => {
      show(await session.onboard.checkBlocklists())
      notify(t('notify.checked'))
    })
  const mute = (r: BlocklistRow, days: MuteDays) =>
    action.run(async () => {
      show(await session.onboard.muteBlocklist(r.address, r.list, days))
      notify(t('notify.muted', { address: r.address, list: r.list }))
    })
  const unmute = (r: BlocklistRow) =>
    action.run(async () => {
      await session.onboard.unmuteBlocklist(r.address, r.list)
      show(await session.onboard.blocklists())
      notify(t('notify.unmuted', { address: r.address, list: r.list }))
    })
  return (
    <Card title={t('card.title')}>
      <p class="muted">
        <Trans
          ns={adminBlocklists}
          k="card.intro"
          slots={{ ipv4: <code>[main] ipv4</code>, ipv6: <code>ipv6</code> }}
        />
      </p>
      <ErrorText error={loaded.error ?? action.error} />
      {status === undefined ? (
        <Loading message={t('card.loading')} />
      ) : (
        <BlocklistsBody status={status} busy={action.busy} onCheck={check} onMute={mute} onUnmute={unmute} />
      )}
    </Card>
  )
}

function BlocklistsBody({
  status,
  busy,
  onCheck,
  onMute,
  onUnmute,
}: {
  status: BlocklistStatus
  busy: boolean
  onCheck: () => void
  onMute: (r: BlocklistRow, days: MuteDays) => void
  onUnmute: (r: BlocklistRow) => void
}): JSX.Element {
  const t = useT(adminBlocklists)
  const groups = blocklistsByAddress(status)
  const attention = groups.filter((g) => g.rows.length > 0)
  const quiet = groups.filter((g) => g.rows.length === 0)
  return (
    <>
      <div class="records-bar">
        <span class="muted tnum">
          {!status.enabled
            ? t('card.off')
            : status.checkedAt
              ? t('card.last', { time: formatTime(status.checkedAt) })
              : t('card.notChecked')}
        </span>
        <button type="button" disabled={busy || !status.enabled || status.addresses.length === 0} onClick={onCheck}>
          {busy ? t('card.checking') : t('card.check')}
        </button>
      </div>
      {status.addresses.length === 0 ? (
        <p data-blocklists="none">
          <Trans
            ns={adminBlocklists}
            k="card.none"
            slots={{
              ipv4: <code>[main] ipv4</code>,
              ipv6: <code>ipv6</code>,
              quickstart: <code>haraka quickstart --ip</code>,
              address: <code>address</code>,
            }}
          />
        </p>
      ) : null}
      {status.skipped.length ? (
        <p class="muted small-text">
          <Trans
            ns={adminBlocklists}
            k="card.skipped"
            slots={{
              items: status.skipped.map((s, i) => (
                <span key={s.value}>
                  {i ? '; ' : ''}
                  <Trans
                    ns={adminBlocklists}
                    k="card.skipped.item"
                    values={{ reason: skipReasonText(s.reason) }}
                    slots={{ value: <span class="mono">{s.value}</span> }}
                  />
                </span>
              )),
            }}
          />
        </p>
      ) : null}
      {status.more ? <p class="muted small-text">{t('card.more', { count: status.more })}</p> : null}
      {attention.length ? (
        <Table label={t('table.label')}>
          <thead>
            <tr>
              <th scope="col">{t('col.address')}</th>
              <th scope="col">{t('col.list')}</th>
              <th scope="col">{t('col.status')}</th>
              <th scope="col">{t('col.answer')}</th>
              <th scope="col">{t('col.actions')}</th>
            </tr>
          </thead>
          {attention.map((g) => (
            <tbody key={g.address}>
              {g.rows.map((r, i) => (
                <Row key={r.list} r={r} first={i === 0 ? g : null} busy={busy} onMute={onMute} onUnmute={onUnmute} />
              ))}
            </tbody>
          ))}
        </Table>
      ) : null}
      {quiet.length ? (
        <ul class="blocklist-clean">
          {quiet.map((g) => (
            <li key={g.address} data-address={g.address}>
              <Trans
                ns={adminBlocklists}
                k="clean.line"
                slots={{
                  address: <span class="mono">{g.address}</span>,
                  status: g.unchecked ? (
                    <span class="muted">{t('clean.unchecked')}</span>
                  ) : (
                    <Badge kind="ok">{t('clean.count', { count: g.clean })}</Badge>
                  ),
                }}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {usesSpamhausWithoutKey(status) ? (
        <p class="muted small-text" data-note="spamhaus">
          <Trans ns={adminBlocklists} k="spamhaus" slots={{ dqs: <code>[dnsbl] dqs_key</code> }} />
        </p>
      ) : null}
    </>
  )
}
