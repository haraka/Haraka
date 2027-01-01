import type { JSX } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ROW_HEIGHT } from '../../src/webmail/appearance.ts'
import { displayName, hue, initials, listDate, snippetSegments } from '../../src/webmail/format.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { labelsOn } from '../../src/webmail/labels.ts'
import { errorText, PAGE, type Row, type Sort, type Tab } from '../../src/webmail/state/mail.ts'
import { appearance, togglePane } from './appearance.ts'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { LabelChips, LabelViewNote } from './labels.tsx'
import { tabKeys } from './roving.ts'
import { mail } from './mail.i18n.ts'
import { emlName, rowMenu } from './mail-menus.tsx'
import { onLongPress } from './long-press.ts'
import { contextMenu } from './menu.tsx'
import { dropdown } from './shell.tsx'
import { DRAG_TYPE } from './sidebar.tsx'
import { openSnooze } from './snooze.tsx'
import { untilText } from '../../src/webmail/snooze.ts'
import { snooze } from '../../src/webmail/snooze.i18n.ts'
import { useSource } from './source.tsx'

const OVERSCAN = 8

const NO_LABELS = {}

const FOLDER_EMPTY = {
  inbox: ['done', 'list.empty.inbox'],
  trash: ['trash', 'list.empty.trash'],
  junk: ['spam', 'list.empty.junk'],
  drafts: ['drafts', 'list.empty.drafts'],
  sent: ['sent', 'list.empty.sent'],
  archive: ['archive', 'list.empty.archive'],
  snoozed: ['snooze', 'list.empty.snoozed'],
} as const

/** The icon and the catalog key of the empty list: a search, a tab, else the folder's own line. */
function emptyState(searching: boolean, tab: Tab, role: string | null) {
  if (searching) return { icon: 'search', text: 'list.empty.search' } as const
  if (tab === 'unread') return { icon: 'inbox', text: 'list.empty.unread' } as const
  if (tab === 'flagged') return { icon: 'flag', text: 'list.empty.flagged' } as const
  if (tab === 'vip') return { icon: 'star', text: 'list.empty.vip' } as const
  const folder =
    role !== null && Object.hasOwn(FOLDER_EMPTY, role) ? FOLDER_EMPTY[role as keyof typeof FOLDER_EMPTY] : null
  return folder === null
    ? ({ icon: 'inbox', text: 'list.empty' } as const)
    : ({ icon: folder[0], text: folder[1] } as const)
}

/**
 * A virtual list: only the rows in view (plus overscan) exist in the DOM, positioned with transforms inside a
 * spacer as tall as the whole list, so 10k conversations scroll like 30.
 */
export function MessageList(): JSX.Element {
  const ctx = useApp()
  const t = useT(mail)
  const ts = useT(snooze)
  const { model, navigate, editDraft } = ctx
  const until = (iso: string): string => untilText(Date.parse(iso), model.now())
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
  const status = useStore(model.store, (s) => s.status)
  const ref = useRef<HTMLDivElement>(null)
  const rowHeight = ROW_HEIGHT[useStore(appearance, (a) => a.density)]
  const [range, setRange] = useState({ start: 0, end: 30 })
  const [scroll, setScroll] = useState({ top: 0, height: 0 })
  const options = useStore(model.store, (s) => s.options)
  const rights = useStore(model.store, () => model.rights)
  const role = useStore(model.store, (s) =>
    s.view.search === '' ? (s.mailboxes.find((m) => m.id === s.view.mailboxId)?.role ?? null) : null,
  )
  // a shared account has no labels: they are keywords of the user's own mailbox
  const labelDefs = useStore(ctx.images.store, (s) => (ctx.account === null ? s.settings.labels : NO_LABELS))
  const frame = useRef(0)
  // Selection mode on a phone: entered by a long press, it lasts while anything is selected, and a tap toggles.
  const touchSelecting = useRef(false)
  if (selected.size === 0) touchSelecting.current = false

  const measure = useCallback(() => {
    const el = ref.current
    if (el === null) return
    const start = Math.max(0, Math.floor(el.scrollTop / rowHeight) - OVERSCAN)
    const end = Math.ceil((el.scrollTop + el.clientHeight) / rowHeight) + OVERSCAN
    setRange((r) => (r.start === start && r.end === end ? r : { start, end }))
    setScroll((s) =>
      s.top === el.scrollTop && s.height === el.clientHeight ? s : { top: el.scrollTop, height: el.clientHeight },
    )
  }, [rowHeight])

  useLayoutEffect(() => {
    if (ref.current !== null) ref.current.scrollTop = 0
    measure()
  }, [key])

  // a change of density keeps the same rows in view
  const shownHeight = useRef(rowHeight)
  useLayoutEffect(() => {
    const el = ref.current
    if (el !== null) el.scrollTop = (el.scrollTop / shownHeight.current) * rowHeight
    shownHeight.current = rowHeight
    measure()
  }, [measure])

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
    const top = i * rowHeight
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + rowHeight > el.scrollTop + el.clientHeight) el.scrollTop = top + rowHeight - el.clientHeight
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
  // one Tab stop in the list: the cursor row, else the first one on screen
  const cursorAt = cursor === null ? -1 : model.indexOf(cursor)
  const stop = cursorAt >= range.start && cursorAt < end ? cursorAt : range.start
  for (let i = range.start; i < end; i++) {
    const row = model.row(i)
    const style = { transform: `translateY(${i * rowHeight}px)` }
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
        tabIndex={i === stop ? 0 : -1}
        onFocus={(e) => e.target === e.currentTarget && model.setCursor(id)}
        draggable
        data-menu-default={cursor === id ? '' : undefined}
        onContextMenu={contextMenu(
          () => t('conversation'),
          () => {
            // a right-click on a row outside the selection acts on that row alone
            if (!selected.has(id)) model.select('click', id)
            return rowMenu(ctx, row, () => showSource(row.email.blobId, emlName(row.email.subject)))
          },
        )}
        onKeyDown={(e) => {
          if (e.key === ' ') {
            e.preventDefault()
            model.select('toggle', id)
          }
        }}
        onDragStart={(e) => {
          const ids = isSel ? [...selected] : [id]
          e.dataTransfer?.setData(DRAG_TYPE, JSON.stringify(ids))
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove'
        }}
        onClick={(e) => click(row, e)}
      >
        <button
          type="button"
          class="avatar"
          style={{ '--h': hue(from.email) }}
          aria-label={isSel ? t('row.deselect') : t('row.select')}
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
              {row.email.snoozed ? (
                <span class="snooze-chip" title={ts('row.snoozedUntil', { when: until(row.email.snoozed.until) })}>
                  <Icon name="snooze" />
                  {ts('row.until', { when: until(row.email.snoozed.until) })}
                </span>
              ) : null}
              {row.email.keywords.$answered ? <Icon name="reply" label={t('row.replied')} /> : null}
              {row.email.hasAttachment ? <Icon name="attach" label={t('row.attachment')} /> : null}
              {row.flagged ? (
                <span class="flag" title={t('row.flagged')}>
                  ⚑
                </span>
              ) : null}
            </span>
            <time dateTime={row.email.receivedAt}>{listDate(row.email.receivedAt)}</time>
          </div>
          <div class="row-bottom">
            <LabelChips refs={labelsOn(row.email.keywords, labelDefs)} />
            <span class="subject">
              {row.snippet?.subject ? <Marked snippet={row.snippet.subject} /> : row.email.subject || t('subject.none')}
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
              title={t('action.archive')}
              aria-label={t('action.archive')}
              onClick={(e) => {
                e.stopPropagation()
                model.archive([id]).catch(() => {})
              }}
            >
              <Icon name="archive" />
            </button>
          ) : null}
          {rights.mayRemoveItems && model.maxSnooze > 0 ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title={ts('action.snooze')}
              aria-label={ts('action.snooze')}
              onClick={(e) => {
                e.stopPropagation()
                openSnooze(model, [id])
              }}
            >
              <Icon name="snooze" />
            </button>
          ) : null}
          {rights.mayRemoveItems ? (
            <button
              type="button"
              class="icon-btn row-act"
              tabIndex={-1}
              title={model.removeDestroys([id]) ? t('action.deleteForever') : t('action.delete')}
              aria-label={model.removeDestroys([id]) ? t('action.deleteForever') : t('action.delete')}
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
              title={row.unread ? t('action.markRead') : t('action.markUnread')}
              aria-label={row.unread ? t('action.markRead') : t('action.markUnread')}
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
              title={row.flagged ? t('action.unflag') : t('action.flag')}
              aria-label={row.flagged ? t('action.unflag') : t('action.flag')}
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

  const first = Math.min(total, Math.floor(scroll.top / rowHeight) + 1)
  const last = Math.min(total, Math.ceil((scroll.top + scroll.height) / rowHeight))
  const tab = options.tab
  const empty = emptyState(view.search !== '', tab, role)
  return (
    <section class="list-pane" aria-label={options.threads ? t('list.conversations') : t('list.messages')}>
      <ListHeader />
      <LabelViewNote />
      {errors.length ? (
        <>
          <div class="search-errors">{errors.join('; ')}</div>
          <div class="search-hint muted">{t('list.searchHint')}</div>
        </>
      ) : null}
      <div class="list" ref={ref} onScroll={onScroll} role="listbox" aria-multiselectable="true" tabIndex={-1}>
        <div class="spacer" style={{ height: `${total * rowHeight}px` }}>
          {rows}
        </div>
        {status === 'error' ? (
          <div class="empty-wrap">
            <div class="empty">
              <Icon name="inbox" />
              <p class="empty-title">{t('list.failed')}</p>
              <button type="button" class="primary" onClick={() => void model.start()}>
                {t('list.retry')}
              </button>
            </div>
          </div>
        ) : loaded && total === 0 ? (
          <div class="empty-wrap">
            <div class="empty">
              <Icon name={empty.icon} />
              <p class="empty-title">{t(empty.text)}</p>
            </div>

            <p class="empty-hints">
              <span>
                <kbd>c</kbd> {t('list.hint.compose')}
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>/</kbd> {t('list.hint.search')}
              </span>
              <span class="empty-dot" aria-hidden="true">
                ·
              </span>
              <span>
                <kbd>?</kbd> {t('list.hint.shortcuts')}
              </span>
            </p>
          </div>
        ) : null}
      </div>
      {total > 0 && last > 0 ? <div class="count-pill">{t('list.range', { first, last, total })}</div> : null}
      {sourceDialog}
    </section>
  )
}

function Marked({ snippet }: { snippet: string }): JSX.Element {
  return <>{snippetSegments(snippet).map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : s.text))}</>
}

const TABS: readonly (readonly [Tab, 'list.tab.all' | 'list.tab.unread' | 'list.tab.flagged' | 'list.tab.vip'])[] = [
  ['all', 'list.tab.all'],
  ['unread', 'list.tab.unread'],
  ['flagged', 'list.tab.flagged'],
  ['vip', 'list.tab.vip'],
]

const SORT_LABELS = {
  newest: 'list.sort.newest',
  oldest: 'list.sort.oldest',
  sender: 'list.sort.sender',
  subject: 'list.sort.subject',
  largest: 'list.sort.largest',
} as const satisfies Record<Sort, string>

/** Above the list: select all, the tabs, the Actions menu (sort, grouping, undo) and the reading pane toggle. */
function ListHeader(): JSX.Element {
  const t = useT(mail)
  const { model, contacts } = useApp()
  const pane = useStore(appearance, (a) => a.pane !== 'off')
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
  const tabs = TABS.filter(([id]) => id !== 'vip' || contacts.available)
  return (
    <div class="list-head">
      <input
        type="checkbox"
        class="select-all"
        aria-label={t('action.selectAll')}
        checked={loaded > 0 && selected >= loaded}
        onChange={(e) => (e.currentTarget.checked ? model.selectAll() : model.clearSelection())}
      />
      <div class="tabs" role="tablist" aria-label={t('list.tabs')} onKeyDown={(e) => tabKeys(e, 'horizontal')}>
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            tabIndex={options.tab === id ? 0 : -1}
            aria-selected={options.tab === id}
            class={`tab${options.tab === id ? ' current' : ''}`}
            onClick={() => report(pick(id))}
          >
            {t(label)}
          </button>
        ))}
      </div>
      <button
        type="button"
        class="tool push-right"
        aria-haspopup="menu"
        onClick={(e) =>
          dropdown(e, t('action.actions'), [
            {
              label: t('list.sort'),
              items: (Object.keys(SORT_LABELS) as Sort[]).map((sort) => ({
                label: t(SORT_LABELS[sort]),
                checked: options.sort === sort,
                run: () => report(model.setOptions({ sort })),
              })),
            },
            {
              label: t('list.group'),
              checked: options.threads,
              run: () => report(model.setOptions({ threads: !options.threads })),
            },
            '-',
            { label: t('action.undo'), icon: 'back', hint: 'z', disabled: !canUndo, run: () => report(model.undo()) },
            { label: t('action.selectAll'), hint: '* a', run: () => model.selectAll() },
            '-',
            { label: t('list.readingPane'), icon: 'pane', checked: pane, run: togglePane },
          ])
        }
      >
        <Icon name="more" />
        <span class="tool-label">{t('action.actions')}</span>
      </button>
      <button
        type="button"
        class="icon-btn"
        aria-label={pane ? t('list.hidePane') : t('list.showPane')}
        title={pane ? t('list.hidePane') : t('list.showPane')}
        onClick={togglePane}
      >
        <Icon name="pane" />
      </button>
    </div>
  )
}
