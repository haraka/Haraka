import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  type AddressBlocklists,
  answerText,
  blocklistAlerts,
  blocklistsByAddress,
  SKIP_REASON,
  usesSpamhausWithoutKey,
} from '../../src/admin-ui/blocklists.ts'
import { formatTime } from '../../src/admin-ui/format.ts'
import type { BlocklistRow, BlocklistStatus, MuteDays } from '../../src/admin-ui/onboard.ts'
import { formatRoute } from '../../src/admin-ui/routes.ts'
import { useAction, useApp, useLoad } from './hooks.ts'
import { Badge, Card, ErrorText, Loading, Table } from './widgets.tsx'

const SHOWN = 6

const MUTES: readonly { days: MuteDays; label: string }[] = [
  { days: 1, label: '1 day' },
  { days: 7, label: '1 week' },
  { days: 30, label: '30 days' },
]

/**
 * On every page of an operator while a sending address is listed on a blocklist and not muted: red, each line naming
 * the list, its answer and where to ask for removal.
 */
export function BlocklistBanner({ status }: { status: BlocklistStatus }): JSX.Element | null {
  const listed = blocklistAlerts(status)
  if (listed.length === 0) return null
  const addresses = new Set(listed.map((r) => r.address)).size
  return (
    <aside class="dns-banner dns-banner-error" aria-label="Blocklist status">
      <p class="dns-banner-head">
        <strong>
          {addresses === 1
            ? 'A sending address of this server is'
            : `${addresses} sending addresses of this server are`}{' '}
          on a DNS blocklist: receivers that use it reject the mail, or file it as spam.
        </strong>{' '}
        <a class="dns-banner-link" href={formatRoute({ view: 'domains' })}>
          See the blocklists
        </a>
      </p>
      <ul>
        {listed.slice(0, SHOWN).map((r) => (
          <li key={`${r.address} ${r.list}`} class="dns-banner-item" data-address={r.address} data-list={r.list}>
            <strong class="mono">{r.address}</strong> on <strong class="mono">{r.list}</strong>
            <span class="dns-banner-msg">{answerText(r)}</span>
            {r.delist ? (
              <>
                {' '}
                <a class="dns-banner-link" href={r.delist} target="_blank" rel="noopener noreferrer">
                  Ask for removal
                </a>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {listed.length > SHOWN ? <p class="dns-banner-more">{listed.length - SHOWN} more on the Domains page</p> : null}
    </aside>
  )
}

function StatusBadge({ r }: { r: BlocklistRow }): JSX.Element {
  if (r.status === 'listed' && r.mutedUntil !== null)
    return <Badge kind="muted">{`Muted until ${formatTime(r.mutedUntil)}`}</Badge>
  if (r.status === 'listed') return <Badge kind="error">Listed</Badge>
  return <Badge kind="warn">Could not check</Badge>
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
  return (
    <tr data-address={r.address} data-list={r.list} data-status={r.status}>
      {first ? (
        <th scope="rowgroup" rowSpan={first.rows.length}>
          <span class="mono">{r.address}</span>
          <div class="muted small-text">{first.clean ? `not listed on ${first.clean} more` : null}</div>
        </th>
      ) : null}
      <td class="mono">{r.list}</td>
      <td>
        <StatusBadge r={r} />
        {r.listedSince ? <div class="muted small-text">since {formatTime(r.listedSince)}</div> : null}
      </td>
      <td class="break">
        {r.status === 'listed' ? answerText(r) : null}
        {r.unchecked ? <div class="muted small-text">Latest check: {r.unchecked}</div> : null}
        {r.status === 'listed' && r.delist ? (
          <div>
            <a href={r.delist} target="_blank" rel="noopener noreferrer">
              Ask for removal
            </a>
          </div>
        ) : null}
      </td>
      <td>
        <div class="actions">
          {r.status !== 'listed' ? null : r.mutedUntil !== null ? (
            <button type="button" class="small" disabled={busy} onClick={() => onUnmute(r)}>
              Unmute
            </button>
          ) : (
            <select
              class="small"
              aria-label={`Mute ${r.address} on ${r.list} for`}
              disabled={busy}
              value=""
              onChange={(e) => {
                const days = Number((e.currentTarget as HTMLSelectElement).value) as MuteDays
                if (days) onMute(r, days)
              }}
            >
              <option value="">Mute for…</option>
              {MUTES.map((m) => (
                <option key={m.days} value={m.days}>
                  {m.label}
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
      notify('Checked the sending addresses')
    })
  const mute = (r: BlocklistRow, days: MuteDays) =>
    action.run(async () => {
      show(await session.onboard.muteBlocklist(r.address, r.list, days))
      notify(`Muted ${r.address} on ${r.list}`)
    })
  const unmute = (r: BlocklistRow) =>
    action.run(async () => {
      await session.onboard.unmuteBlocklist(r.address, r.list)
      show(await session.onboard.blocklists())
      notify(`Unmuted ${r.address} on ${r.list}`)
    })
  return (
    <Card title="Blocklists">
      <p class="muted">
        This server's own sending addresses (onboard.ini <code>[main] ipv4</code> and <code>ipv6</code>, and the egress
        sources of shaping pools) are checked against DNS blocklists once a day. The operators get a mail when an
        address is listed or delisted.
      </p>
      <ErrorText error={loaded.error ?? action.error} />
      {status === undefined ? (
        <Loading what="blocklists" />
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
  const groups = blocklistsByAddress(status)
  const attention = groups.filter((g) => g.rows.length > 0)
  const quiet = groups.filter((g) => g.rows.length === 0)
  return (
    <>
      <div class="records-bar">
        <span class="muted tnum">
          {!status.enabled
            ? 'Checks are off: onboard.ini [dnsbl] enabled = false'
            : status.checkedAt
              ? `Last checked ${formatTime(status.checkedAt)}`
              : 'Not checked yet'}
        </span>
        <button type="button" disabled={busy || !status.enabled || status.addresses.length === 0} onClick={onCheck}>
          {busy ? 'Checking…' : 'Check now'}
        </button>
      </div>
      {status.addresses.length === 0 ? (
        <p data-blocklists="none">
          No public sending address is configured, so none is checked. Set this server's public addresses in onboard.ini{' '}
          <code>[main] ipv4</code> and <code>ipv6</code> (what <code>haraka quickstart --ip</code> writes), or the{' '}
          <code>address</code> of an egress source in shaping.yaml.
        </p>
      ) : null}
      {status.skipped.length ? (
        <p class="muted small-text">
          Not checked:{' '}
          {status.skipped.map((s, i) => (
            <span key={s.value}>
              {i ? '; ' : ''}
              <span class="mono">{s.value}</span> ({SKIP_REASON[s.reason] ?? s.reason})
            </span>
          ))}
          .
        </p>
      ) : null}
      {status.more ? (
        <p class="muted small-text">
          {status.more} more configured {status.more === 1 ? 'address is' : 'addresses are'} not checked: at most 32
          are.
        </p>
      ) : null}
      {attention.length ? (
        <Table label="Blocklist listings">
          <thead>
            <tr>
              <th scope="col">Address</th>
              <th scope="col">List</th>
              <th scope="col">Status</th>
              <th scope="col">Answer</th>
              <th scope="col">Actions</th>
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
              <span class="mono">{g.address}</span>:{' '}
              {g.unchecked ? (
                <span class="muted">not checked yet</span>
              ) : (
                <Badge kind="ok">{`not listed on ${g.clean} ${g.clean === 1 ? 'list' : 'lists'}`}</Badge>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {usesSpamhausWithoutKey(status) ? (
        <p class="muted small-text" data-note="spamhaus">
          Spamhaus refuses queries that come through a public resolver (Google, Cloudflare, Quad9 and the like) or that
          pass its free volume; those answers show as "could not check", never as a listing. Use a resolver of your own,
          or a free Spamhaus DQS key in onboard.ini <code>[dnsbl] dqs_key</code>.
        </p>
      ) : null}
    </>
  )
}
