import { PRESETS } from 'haraka/core/rights'
import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import type { Principal } from '../../src/admin-ui/directory.ts'
import {
  type AccountShare,
  granteeLabel,
  KIND_LABELS,
  KINDS,
  LEVELS,
  levelOf,
  SEEN_LABELS,
  SEND_LABELS,
  type SeenMode,
  type SendRight,
  type TemplateKind,
  shareRights,
  shareProblem,
} from '../../src/admin-ui/sharing.ts'
import { emailAddress } from '../../src/admin-ui/validate.ts'
import { formValues, useAction, useApp, useLoad } from './hooks.ts'
import { Card, ConfirmButton, EmptyState, ErrorText, Loading, Table } from './widgets.tsx'

type Draft = {
  grantee: string | null
  label: string
  rights: Partial<Record<TemplateKind, string>>
  send: SendRight | null
}

/** What a new grant starts with: a team mailbox's members read, file and reply as it; a delegate gets nothing yet. */
const fresh = (shared: boolean): Draft =>
  shared
    ? {
        grantee: null,
        label: '',
        rights: { mailbox: PRESETS.mailbox.write, calendar: PRESETS.calendar.read },
        send: 'as',
      }
    : { grantee: null, label: '', rights: {}, send: null }

/**
 * Account shares of one account (DESIGN §2): who may use a shared mailbox, or an individual's delegates, with a
 * level per kind and a send right; plus the account's \Seen mode. Admins set these without gaining data access.
 */
export function AccountSharingCard({ owner }: { owner: Principal }): JSX.Element {
  const { session, notify } = useApp()
  const account = owner.account as string
  const shared = owner.kind === 'shared'
  const list = useLoad(() => session.sharing.shares(account), [account])
  const action = useAction()
  const [draft, setDraft] = useState<Draft>(fresh(shared))
  const [problem, setProblem] = useState<string | null>(null)

  const submit = (e: Event) => {
    const f = formValues(e)
    const rights = shareRights(draft.rights)
    let address: string | null = null
    if (draft.grantee === null && f.everyone !== 'on') {
      address = emailAddress(f.who ?? '')
      if (address === null) return setProblem('Enter the address of a person or a group.')
    }
    const nothing = Object.keys(rights).length === 0 && draft.send === null
    if (nothing && draft.grantee === null) return setProblem('Choose some access or a send right.')
    setProblem(null)
    void action.run(async () => {
      const grantee = draft.grantee ?? address ?? 'anyone'
      const label = draft.grantee === null ? (address ?? 'Everyone in the tenant') : draft.label
      try {
        if (nothing) await session.sharing.removeShare(account, grantee)
        else await session.sharing.setShare(account, grantee, { rights, send: draft.send })
      } catch (err) {
        throw new Error(shareProblem(err, label))
      }
      notify(`${nothing ? 'Removed' : 'Saved'} access for ${label}`)
      setDraft(fresh(shared))
      list.reload()
    })
  }

  const edit = (s: AccountShare) => {
    setProblem(null)
    action.clear()
    setDraft({ grantee: s.grantee, label: granteeLabel(s), rights: { ...s.rights }, send: s.send })
  }

  const items = list.data?.items ?? []
  return (
    <Card title={shared ? 'Who can use this mailbox' : 'Delegation'}>
      <p class="muted">
        {shared
          ? 'Members use this mailbox with their own sign-in; it has no password of its own.'
          : `People who may use ${owner.name}'s mail, calendars and contacts, and send for it.`}
      </p>
      <ErrorText error={list.error} />
      {list.data === undefined ? (
        list.error ? null : (
          <Loading what="access" />
        )
      ) : items.length === 0 ? (
        <EmptyState icon="accounts" inline title="Nobody else has access." />
      ) : (
        <Table label="Access">
          <thead>
            <tr>
              <th scope="col">Who</th>
              {KINDS.map((k) => (
                <th key={k} scope="col">
                  {KIND_LABELS[k]}
                </th>
              ))}
              <th scope="col">Sending</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.map((s) => (
              <tr key={s.grantee} data-grantee={s.grantee}>
                <th scope="row">{granteeLabel(s)}</th>
                {KINDS.map((k) => (
                  <td key={k}>{levelOf(k, s.rights[k]).label}</td>
                ))}
                <td>{SEND_LABELS[s.send ?? 'none']}</td>
                <td>
                  <div class="actions">
                    <button
                      type="button"
                      class="small"
                      aria-label={`Change access for ${granteeLabel(s)}`}
                      onClick={() => edit(s)}
                    >
                      Change
                    </button>
                    <ConfirmButton
                      label="Remove"
                      confirm={`Remove all access for ${granteeLabel(s)}?`}
                      onConfirm={() =>
                        action.run(async () => {
                          await session.sharing.removeShare(account, s.grantee)
                          notify(`Removed access for ${granteeLabel(s)}`)
                          if (draft.grantee === s.grantee) setDraft(fresh(shared))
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
      <form class="form" onSubmit={submit} key={draft.grantee ?? 'new'} aria-label="Access form">
        <h3>{draft.grantee === null ? 'Give access' : `Change access for ${draft.label}`}</h3>
        {draft.grantee === null ? (
          <>
            <label>
              Person or group (address)
              <input name="who" type="email" autocomplete="off" />
            </label>
            <label class="check">
              <input type="checkbox" name="everyone" /> Everyone in the tenant instead
            </label>
          </>
        ) : null}
        {KINDS.map((k) => {
          const current = levelOf(k, draft.rights[k])
          const options = LEVELS[k].some((l) => l.id === current.id) ? LEVELS[k] : [...LEVELS[k], current]
          return (
            <label key={k}>
              {KIND_LABELS[k]}
              <select
                onChange={(e) =>
                  setDraft({ ...draft, rights: { ...draft.rights, [k]: (e.currentTarget as HTMLSelectElement).value } })
                }
              >
                {options.map((l) => (
                  <option key={l.id} value={l.rights} selected={l.id === current.id}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
          )
        })}
        <label>
          Sending
          <select
            onChange={(e) => {
              const v = (e.currentTarget as HTMLSelectElement).value
              setDraft({ ...draft, send: v === 'none' ? null : (v as SendRight) })
            }}
          >
            {(['none', 'as', 'on-behalf'] as const).map((s) => (
              <option key={s} value={s} selected={(draft.send ?? 'none') === s}>
                {SEND_LABELS[s]}
              </option>
            ))}
          </select>
        </label>
        <ErrorText error={problem ?? action.error} />
        <div class="buttons">
          <button class="primary" type="submit" disabled={action.busy}>
            Save access
          </button>
          {draft.grantee === null ? null : (
            <button type="button" onClick={() => setDraft(fresh(shared))}>
              Cancel
            </button>
          )}
        </div>
      </form>
      {list.data ? <SeenSetting account={account} seen={list.data.settings.seen} onSaved={list.reload} /> : null}
    </Card>
  )
}

function SeenSetting({ account, seen, onSaved }: { account: string; seen: SeenMode; onSaved: () => void }) {
  const { session, notify } = useApp()
  const action = useAction()
  const submit = (e: Event) => {
    const value = formValues(e).seen as SeenMode
    void action.run(async () => {
      await session.sharing.setSeen(account, value)
      notify('Saved the read/unread setting')
      onSaved()
    })
  }
  return (
    <form class="form" onSubmit={submit} key={seen}>
      <fieldset>
        <legend>Read and unread messages</legend>
        {(['per-user', 'shared'] as const).map((m) => (
          <label key={m} class="check">
            <input type="radio" name="seen" value={m} defaultChecked={seen === m} /> {SEEN_LABELS[m]}
          </label>
        ))}
      </fieldset>
      <ErrorText error={action.error} />
      <button type="submit" disabled={action.busy}>
        Save read/unread setting
      </button>
    </form>
  )
}
