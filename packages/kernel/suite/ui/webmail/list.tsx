import type { JSX } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { displayName, hue, initials, listDate, snippetSegments } from '../../src/webmail/format.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { errorText, PAGE, type Row, type Sort, type Tab } from '../../src/webmail/state/mail.ts'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { emlName, rowMenu } from './mail-menus.tsx'
import { onLongPress } from './long-press.ts'
import { contextMenu } from './menu.tsx'
import { dropdown } from './shell.tsx'
import { DRAG_TYPE } from './sidebar.tsx'
import { useSource } from './source.tsx'

export const ROW_HEIGHT = 64
const OVERSCAN = 8

/**
 * A virtual list: only the rows in view (plus overscan) exist in the DOM, positioned with transforms inside a
 * spacer as tall as the whole list, so 10k conversations scroll like 30.
 */
export function MessageList(): JSX.Element {
  const ctx = useApp()
  const { model, navigate, editDraft } = ctx
  const { showSource, sourceDialog } = useSource()
  const total = useStore(model.store, (s) => s.list.total)
  const loaded = useStore(model.store, (s) => s.list.loaded)
  const key = useStore(model.store, (s) => s.list.key)
  useStore(model.store, (s) => s.version)
  useStore(model.store, (s) => s.list.ids)
  const cursor = useStore(model.store, (s) => s.cursor)
  const selected = useStore(model.store, (s) => s.selected)
  const openThread = useStore(model.store, (s) => s.open?.threadId ?? null)
  const view = useStore(model.store, (s) => s.view)
  const errors = useStore(model.store, (s) => s.list.errors)
  const ref = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState({ start: 0, end: 30 })
  const [scroll, setScroll] = useState({ top: 0, height: 0 })
  const options = useStore(model.store, (s) => s.options)
  const rights = useStore(model.store, () => model.rights)
  const role = useStore(model.store, (s) =>
    s.view.search === '' ? (s.mailboxes.find((m) => m.id === s.view.mailboxId)?.role ?? null) : null,
  )
  const frame = useRef(0)
  // Selection mode on a phone: entered by a long press, it lasts while anything is selected, and a tap toggles.
  const touchSelecting = useRef(false)
  if (selected.size === 0) touchSelecting.current = false

  const measure = useCallback(() => {
    const el = ref.current
    if (el === null) return
    const start = Math.max(0, Math.floor(el.scrollTop / ROW_HEIGHT) - OVERSCAN)
    const end = Math.ceil((el.scrollTop + el.clientHeight) / ROW_HEIGHT) + OVERSCAN
    setRange((r) => (r.start === start && r.end === end ? r : { start, end }))
    setScroll((s) =>
      s.top === el.scrollTop && s.height === el.clientHeight ? s : { top: el.scrollTop, height: el.clientHeight },
    )
  }, [])

  useLayoutEffect(() => {
    if (ref.current !== null) ref.current.scrollTop = 0
    measure()
  }, [key, measure])

  useEffect(() => {
    const el = ref.current
    if (el === null) return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [measure])

  useEffect(() => {
    const el = ref.current
    if (el === null) return
    return onLongPress(el, (at) => {
      const id = at.closest<HTMLElement>('.row[data-id]')?.dataset.id
      if (id === undefined) return
      model.select(touchSelecting.current ? 'range' : 'add', id)
      touchSelecting.current = true
    })
  }, [model])

  useEffect(() => {
    model.ensureRange(range.start, range.end + PAGE / 2).catch(() => {})
  }, [range, total, model])

  // Keep the cursor row in view when the keyboard moves it.
  useEffect(() => {
    const el = ref.current
    if (el === null || cursor === null) return
    const i = model.indexOf(cursor)
    if (i === -1) return
    const top = i * ROW_HEIGHT
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW_HEIGHT > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_HEIGHT - el.clientHeight
  }, [cursor, model])

  const onScroll = (): void => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(measure)
  }

  const click = (row: Row, e: MouseEvent): void => {
    const id = row.email.id
    if (e.shiftKey) model.select('range', id)
    else if (e.metaKey || e.ctrlKey || touchSelecting.current) model.select('toggle', id)
    else {
      model.select('click', id)
      if (row.email.keywords.$draft === true && view.search === '' && model.mailbox('drafts')?.id === view.mailboxId) {
        editDraft(id).catch(() => {})
        return
      }
      navigate(formatRoute({ kind: 'mail', mailboxId: view.mailboxId, search: view.search, thread: id }))
    }
  }

  const rows: JSX.Element[] = []
  const end = Math.min(range.end, total)
  for (let i = range.start; i < end; i++) {
    const row = model.row(i)
    const style = { transform: `translateY(${i * ROW_HEIGHT}px)` }
    if (row === undefined) {
      rows.push(<div key={`p${i}`} class="row placeholder" style={style} aria-hidden="true" />)
      continue
    }
    const id = row.email.id
    const isSel = selected.has(id)
    const from = row.email.from?.[0] ?? { name: null, email: '' }
    rows.push(
      <div
        key={id}
        role="option"
        aria-selected={isSel}
        data-id={id}
        class={`row${row.unread ? ' unread' : ''}${isSel ? ' selected' : ''}${cursor === id ? ' cursor' : ''}${openThread === row.email.threadId ? ' open' : ''}`}
        style={style}
        tabIndex={-1}
        draggable
        data-menu-default={cursor === id ? '' : undefined}
        onContextMenu={contextMenu('Conversation', () => {
          // a right-click on a row outside the selection acts on that row alone
          if (!selected.has(id)) model.select('click', id)
          return rowMenu(ctx, row, () => showSource(row.email.blobId, emlName(row.email.subject)))
        })}
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault()
            model.select('toggle', id)
          }
        }}
        onDragStart={(e) => {
          const ids = isSel ? [...selected] : [id]
          e.dataTransfer?.setData(DRAG_TYPE, JSON.stringify(ids))
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
        }}
        onClick={(e) => click(row, e)}
      >
        <button
          type="button"
          class="avatar"
          style={{ '--h': hue(from.email) }}
          aria-label={isSel ? 'Deselect' : 'Select'}
          onClick={(e) => {
            e.stopPropagation()
            model.select(e.shiftKey ? 'range' : 'toggle', id)
          }}
        >
          {isSel ? '✓' : initials(from)}
        </button>
        <div class="row-main">
          <div class="row-top">
            <span class="from">{displayName(from)}</span>
            {row.count > 1 ? <span class="thread-count">{row.count}</span> : null}
            <span class="row-icons">
              {row.email.keywords.$answered ? <Icon name="reply" label="Replied" /> : null}
              {row.email.hasAttachment ? <Icon name="attach" label="Has attachment" /> : null}
              {row.flagged ? (
                <span class="flag" title="Flagged">
                  ⚑
                </span>
              ) : null}
            </span>
            <time dateTime={row.email.receivedAt}>{listDate(row.email.receivedAt)}</time>
          </div>
          <div class="row-bottom">
            <span class="subject">
              {row.snippet?.subject ? <Marked snippet={row.snippet.subject} /> : row.email.subject || '(no subject)'}
            </span>
            <span class="preview">
              {' '}
              {row.snippet?.preview ? <Marked snippet={row.snippet.preview} /> : row.email.preview}
            </span>
          </div>
        </div>
        <div class="row-actions">
          {rights.mayRemoveItems && role !== 'archive' ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title="Archive"
              aria-label="Archive"
              onClick={(e) => {
                e.stopPropagation()
                model.archive([id]).catch(() => {})
              }}
            >
              <Icon name="archive" />
            </button>
          ) : null}
          {rights.mayRemoveItems ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title="Delete"
              aria-label="Delete"
              onClick={(e) => {
                e.stopPropagation()
                model.remove([id]).catch(() => {})
              }}
            >
              <Icon name="trash" />
            </button>
          ) : null}
          {rights.maySetSeen ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title={row.unread ? 'Mark read' : 'Mark unread'}
              aria-label={row.unread ? 'Mark read' : 'Mark unread'}
              onClick={(e) => {
                e.stopPropagation()
                model.setKeyword([id], '$seen', row.unread).catch(() => {})
              }}
            >
              <Icon name="unread" />
            </button>
          ) : null}
          {rights.maySetKeywords ? (
            <button
              type="button"
              class={`icon-btn row-act${row.flagged ? ' flagged' : ''}`}
              tabIndex={-1}
              title={row.flagged ? 'Unflag' : 'Flag'}
              aria-label={row.flagged ? 'Unflag' : 'Flag'}
              onClick={(e) => {
                e.stopPropagation()
                model.setKeyword([id], '$flagged', !row.flagged).catch(() => {})
              }}
            >
              <Icon name="flag" />
            </button>
          ) : null}
        </div>
      </div>,
    )
  }

  const first = Math.min(total, Math.floor(scroll.top / ROW_HEIGHT) + 1)
  const last = Math.min(total, Math.ceil((scroll.top + scroll.height) / ROW_HEIGHT))
  const tab = options.tab
  return (
    <section class="list-pane" aria-label={options.threads ? 'Conversations' : 'Messages'}>
      <ListHeader />
      {errors.length ? <div class="search-errors">{errors.join('; ')}</div> : null}
      <div class="list" ref={ref} onScroll={onScroll} role="listbox" aria-multiselectable="true" tabIndex={-1}>
        <div class="spacer" style={{ height: `${total * ROW_HEIGHT}px` }}>
          {rows}
        </div>
        {loaded && total === 0 ? (
          <div class="empty-wrap">
            <div class="empty">
              <Icon name={view.search ? 'search' : tab === 'vip' ? 'star' : tab === 'flagged' ? 'flag' : 'inbox'} />
              <p class="empty-title">
                {view.search
                  ? 'No messages match your search'
                  : tab === 'unread'
                    ? 'No unread messages'
                    : tab === 'flagged'
                      ? 'No flagged messages'
                      : tab === 'vip'
                        ? 'No messages from your VIPs. Mark a contact as a VIP from its menu.'
                        : 'No messages'}
              </p>
            </div>
            <p class="empty-hints">
              <span>
                <kbd>c</kbd> Compose
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>/</kbd> Search
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>?</kbd> Shortcuts
              </span>
            </p>
          </div>
        ) : null}
      </div>
      {total > 0 && last > 0 ? (
        <div class="count-pill">
          {first.toLocaleString()}–{last.toLocaleString()} of {total.toLocaleString()}
        </div>
      ) : null}
      {sourceDialog}
    </section>
  )
}

function Marked({ snippet }: { snippet: string }): JSX.Element {
  return <>{snippetSegments(snippet).map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : s.text))}</>
}

const TABS: readonly (readonly [Tab, string])[] = [
  ['all', 'All'],
  ['unread', 'Unread'],
  ['flagged', 'Flagged'],
  ['vip', 'VIPs'],
]

const SORT_LABELS: Readonly<Record<Sort, string>> = {
  newest: 'Newest first',
  oldest: 'Oldest first',
  sender: 'Sender',
  subject: 'Subject',
  largest: 'Largest first',
}

/** Above the list: select all, the tabs, the Actions menu (sort, grouping, undo) and the reading pane toggle. */
function ListHeader(): JSX.Element {
  const { model, contacts, pane, setPane } = useApp()
  const options = useStore(model.store, (s) => s.options)
  const canUndo = useStore(model.store, (s) => s.canUndo)
  const selected = useStore(model.store, (s) => s.selected.size)
  const loaded = useStore(model.store, (s) => s.list.ids.filter((x) => x !== undefined).length)
  const report = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  const pick = async (tab: Tab): Promise<void> => {
    const vips = tab === 'vip' ? await contacts.vipAddresses() : options.vips
    await model.setOptions({ tab, vips })
  }
  const tabs = TABS.filter(([t]) => t !== 'vip' || contacts.available)
  return (
    <div class="list-head">
      <input
        type="checkbox"
        class="select-all"
        aria-label="Select all"
        checked={loaded > 0 && selected >= loaded}
        onChange={(e) => (e.currentTarget.checked ? model.selectAll() : model.clearSelection())}
      />
      <div class="tabs" role="tablist" aria-label="Show">
        {tabs.map(([t, label]) => (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={options.tab === t}
            class={`tab${options.tab === t ? ' current' : ''}`}
            onClick={() => report(pick(t))}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        type="button"
        class="tool push-right"
        aria-haspopup="menu"
        onClick={(e) =>
          dropdown(e, 'Actions', [
            {
              label: 'Sort',
              items: (Object.keys(SORT_LABELS) as Sort[]).map((sort) => ({
                label: SORT_LABELS[sort],
                checked: options.sort === sort,
                run: () => report(model.setOptions({ sort })),
              })),
            },
            {
              label: 'Group into conversations',
              checked: options.threads,
              run: () => report(model.setOptions({ threads: !options.threads })),
            },
            '-',
            { label: 'Undo', icon: 'back', hint: 'z', disabled: !canUndo, run: () => report(model.undo()) },
            { label: 'Select all', hint: '* a', run: () => model.selectAll() },
            '-',
            { label: 'Reading pane', icon: 'pane', checked: pane, run: () => setPane(!pane) },
          ])
        }
      >
        <Icon name="more" />
        <span class="tool-label">Actions</span>
      </button>
      <button
        type="button"
        class="icon-btn"
        aria-label={pane ? 'Hide the reading pane' : 'Show the reading pane'}
        title={pane ? 'Hide the reading pane' : 'Show the reading pane'}
        onClick={() => setPane(!pane)}
      >
        <Icon name="pane" />
      </button>
    </div>
  )
}
