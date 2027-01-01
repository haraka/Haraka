import type { JSX } from 'preact'
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Store } from '../../src/webmail/state/store.ts'
import { useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { shell } from './shell.i18n.ts'

export interface MenuItem {
  readonly label: string
  readonly icon?: string
  /** A colour square in place of the icon (a calendar's colour). */
  readonly swatch?: string
  /** A colour square that stays beside the label; `checked` then adds a ✓ at the end. */
  readonly dot?: string
  readonly hint?: string
  /** A count in a red badge at the end of the item; screen readers get `label` (the count and what it counts). */
  readonly badge?: { readonly count: number | string; readonly label: string }
  readonly run?: () => unknown
  readonly items?: readonly MenuEntry[]
  readonly disabled?: boolean
  readonly checked?: boolean
  readonly danger?: boolean
}

/** `'-'` is a separator; `false`, `null` and `undefined` are dropped, so a builder can write `cond && item`. */
export type MenuEntry = MenuItem | '-' | false | null | undefined

interface Open {
  readonly id: number
  readonly items: readonly MenuEntry[]
  readonly label: string
  readonly x: number
  readonly y: number
  readonly keyboard: boolean
  /** Focus returns here when the menu closes. */
  readonly invoker: HTMLElement | null
}

const menus = new Store<{ open: Open | null }>({ open: null })
let keyboardOpen = false
let opened = 0

const NOT_TEXT = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'color', 'range', 'file', 'image'])

/** Text fields keep the browser's menu (spelling, paste). */
const inField = (t: EventTarget | null): boolean =>
  t instanceof HTMLElement &&
  (t.isContentEditable ||
    /^(TEXTAREA|SELECT)$/.test(t.tagName) ||
    (t instanceof HTMLInputElement && !NOT_TEXT.has(t.type)))

export function openMenu(
  items: readonly MenuEntry[],
  at: { x: number; y: number },
  opts: { label: string; invoker?: HTMLElement | null; keyboard?: boolean },
): void {
  if (!items.some((i) => i && i !== '-')) return
  const active = document.activeElement
  menus.set({
    open: {
      id: ++opened,
      items,
      label: opts.label,
      x: at.x,
      y: at.y,
      keyboard: opts.keyboard ?? keyboardOpen,
      invoker: opts.invoker ?? (active instanceof HTMLElement && active !== document.body ? active : null),
    },
  })
}

export function closeMenu(): void {
  menus.set({ open: null })
}

/**
 * The `onContextMenu` handler for an object: our menu instead of the browser's, except over text fields, which keep
 * theirs. The innermost object with a menu wins. `build` returns the entries, or null for the browser's menu.
 */
export function contextMenu(
  label: string | (() => string),
  build: (e: MouseEvent) => readonly MenuEntry[] | null,
): (e: MouseEvent) => void {
  return (e) => {
    if (inField(e.target) || e.defaultPrevented) return
    const items = build(e)
    if (items === null) return
    e.preventDefault()
    const el = e.currentTarget as HTMLElement
    // a button's click from the keyboard has no pointer position: open below the button
    const fromKeys = e.type === 'click' && e.detail === 0
    const r = el.getBoundingClientRect()
    openMenu(items, fromKeys ? { x: r.left, y: r.bottom } : { x: e.clientX, y: e.clientY }, {
      label: typeof label === 'string' ? label : label(),
      invoker: el,
      keyboard: fromKeys || keyboardOpen,
    })
  }
}

/**
 * The context-menu key and Shift+F10 open the menu of the focused object; with nothing focused (or no menu there),
 * of the element marked `data-menu-default` (the cursor row). The browser sends no contextmenu for Shift+F10 on every
 * platform, so the keys are handled here and the event is sent to the object.
 */
function menuKey(e: KeyboardEvent): void {
  if (!(e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey))) return
  if (inField(e.target) || menus.get().open !== null) return
  const active = document.activeElement
  const candidates = [
    active instanceof HTMLElement && active !== document.body ? active : null,
    document.querySelector<HTMLElement>('[data-menu-default]'),
  ]
  for (const el of candidates) {
    if (el === null) continue
    const r = el.getBoundingClientRect()
    const ev = new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: r.left + Math.min(24, r.width / 2),
      clientY: r.top + Math.min(r.height, 32),
    })
    keyboardOpen = true
    try {
      el.dispatchEvent(ev)
    } finally {
      keyboardOpen = false
    }
    if (ev.defaultPrevented) {
      e.preventDefault()
      return
    }
  }
}

/** The horizontal room for a popup: the app shell, which is a centred column on screens wider than --shell-max. */
export function shellEdges(el: Element): { left: number; right: number } {
  const shell = el.closest('.app')?.getBoundingClientRect()
  return { left: shell?.left ?? 0, right: shell?.right ?? document.documentElement.clientWidth }
}

/** The one menu on screen, mounted once by the app. */
export function MenuHost(): JSX.Element | null {
  const open = useStore(menus, (s) => s.open)
  useEffect(() => {
    addEventListener('keydown', menuKey)
    return () => removeEventListener('keydown', menuKey)
  }, [])
  // a layout effect: the listeners must be there before the next key or click, not after the next paint
  useLayoutEffect(() => {
    if (open === null) return
    const outside = (e: Event): void => {
      if (!(e.target instanceof Element && e.target.closest('.ctx-menu'))) closeMenu()
    }
    const close = (): void => closeMenu()
    // keys before the menu takes focus (it is placed first) must not reach the app underneath
    const keys = (e: KeyboardEvent): void => {
      // the effect's cleanup runs after paint: a key right after the menu closed belongs to the app
      if (menus.get().open === null) return
      if (e.target instanceof Element && e.target.closest('.ctx-menu')) return
      e.stopPropagation()
      e.preventDefault()
      if (e.key === 'Escape') closeMenu()
    }
    addEventListener('keydown', keys, true)
    addEventListener('pointerdown', outside, true)
    // wheel, not scroll: the list scrolls by itself to keep the row the menu is for in view
    addEventListener('wheel', outside, true)
    addEventListener('resize', close)
    addEventListener('blur', close)
    addEventListener('hashchange', close)
    return () => {
      removeEventListener('keydown', keys, true)
      removeEventListener('pointerdown', outside, true)
      removeEventListener('wheel', outside, true)
      removeEventListener('resize', close)
      removeEventListener('blur', close)
      removeEventListener('hashchange', close)
    }
  }, [open])
  if (open === null) return null
  const finish = (run?: () => unknown): void => {
    closeMenu()
    if (open.invoker?.isConnected) open.invoker.focus({ preventScroll: true })
    if (run)
      Promise.resolve()
        .then(run)
        .catch(() => {})
  }
  return (
    <MenuList
      key={open.id}
      items={open.items}
      label={open.label}
      at={{ x: open.x, y: open.y }}
      focusFirst={open.keyboard}
      onPick={finish}
      onBack={() => finish()}
    />
  )
}

function MenuList({
  items,
  label,
  at,
  focusFirst,
  onPick,
  onBack,
  parent,
}: {
  items: readonly MenuEntry[]
  label: string
  at: { x: number; y: number }
  focusFirst: boolean
  onPick: (run?: () => unknown) => void
  /** Escape or ArrowLeft: the root closes, a submenu returns to its item. */
  onBack: () => void
  /** A submenu's opening item: the submenu sits beside it. */
  parent?: DOMRect
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [sub, setSub] = useState<{ index: number; rect: DOMRect; keyboard: boolean } | null>(null)
  const list = items.filter((e, i, all): e is MenuItem | '-' => {
    if (!e) return false
    if (e !== '-') return true
    // no separator first, last or twice
    const before = all.slice(0, i).some((x) => x && x !== '-')
    const next = all.slice(i + 1).find((x) => !!x)
    return before && next !== undefined && next !== '-'
  })

  // Measure, then place inside the viewport: flip a submenu to the left, push a menu up or in from the edges.
  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const edge = shellEdges(el)
    const vh = document.documentElement.clientHeight
    let left = parent ? parent.right - 2 : at.x
    let top = parent ? parent.top - 5 : at.y
    if (left + w > edge.right - 4) left = parent ? parent.left - w + 2 : edge.right - w - 4
    if (top + h > vh - 4) top = vh - h - 4
    setPos({ left: Math.max(edge.left + 4, left), top: Math.max(4, top) })
  }, [])

  useEffect(() => {
    if (pos === null) return
    const el = ref.current
    if (focusFirst) el?.querySelector<HTMLElement>('[role^=menuitem]:not([aria-disabled=true])')?.focus()
    else el?.focus()
  }, [pos === null])

  const itemEls = (): HTMLElement[] =>
    Array.from(ref.current?.querySelectorAll<HTMLElement>(':scope > [role^=menuitem]:not([aria-disabled=true])') ?? [])

  const openSub = (index: number, el: HTMLElement, keyboard: boolean): void =>
    setSub({ index, rect: el.getBoundingClientRect(), keyboard })

  const activate = (item: MenuItem, index: number, el: HTMLElement, keyboard: boolean): void => {
    if (item.disabled) return
    if (item.items) openSub(index, el, keyboard)
    else onPick(item.run)
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    // the menu owns the keyboard: no app shortcut runs underneath
    e.stopPropagation()
    const els = itemEls()
    const at = els.indexOf(document.activeElement as HTMLElement)
    const focus = (i: number): void => els[(i + els.length) % els.length]?.focus()
    const current = document.activeElement as HTMLElement
    const index = Number(current?.dataset?.index ?? -1)
    const item = list[index]
    switch (e.key) {
      case 'ArrowDown':
        focus(at + 1)
        break
      case 'ArrowUp':
        focus(at === -1 ? -1 : at - 1)
        break
      case 'Home':
        focus(0)
        break
      case 'End':
        focus(-1)
        break
      case 'ArrowRight':
        if (item && item !== '-' && item.items && !item.disabled) openSub(index, current, true)
        break
      case 'ArrowLeft':
        if (parent) onBack()
        break
      case 'Escape':
        onBack()
        break
      case 'Tab':
        onPick()
        break
      case 'Enter':
      case ' ':
        if (item && item !== '-') activate(item, index, current, true)
        break
      default: {
        if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return
        // type-ahead: the next item starting with the letter
        const k = e.key.toLowerCase()
        const order = [...els.slice(at + 1), ...els.slice(0, at + 1)]
        order.find((x) => x.textContent?.trim().toLowerCase().startsWith(k))?.focus()
      }
    }
    e.preventDefault()
  }

  const subItem = sub === null ? undefined : list[sub.index]
  return (
    <>
      <div
        ref={ref}
        class="ctx-menu"
        role="menu"
        aria-label={label}
        tabIndex={-1}
        style={
          pos === null ? { visibility: 'hidden', left: 0, top: 0 } : { left: `${pos.left}px`, top: `${pos.top}px` }
        }
        onKeyDown={onKeyDown}
        onContextMenu={(e) => e.preventDefault()}
      >
        {list.map((item, i) => {
          if (item === '-') return <hr key={`s${i}`} class="ctx-sep" />
          const props = {
            'aria-disabled': item.disabled ? ('true' as const) : undefined,
            'aria-haspopup': item.items ? ('menu' as const) : undefined,
            'aria-expanded': item.items ? sub?.index === i : undefined,
            'aria-keyshortcuts': item.hint,
            'data-index': i,
            class: `ctx-item${item.danger ? ' danger' : ''}${item.dot ? ' has-dot' : ''}${sub?.index === i ? ' active' : ''}`,
            onClick: (e: MouseEvent) => activate(item, i, e.currentTarget as HTMLElement, false),
            onPointerEnter: (e: PointerEvent) => {
              if (item.disabled) return
              const el = e.currentTarget as HTMLElement
              el.focus()
              if (item.items) openSub(i, el, false)
              else setSub(null)
            },
          }
          const body = (
            <>
              <span class="ctx-icon" aria-hidden="true">
                {item.dot ? (
                  <span class="swatch-dot" style={{ background: item.dot }} />
                ) : item.checked ? (
                  '✓'
                ) : item.swatch ? (
                  <span class="swatch-dot" style={{ background: item.swatch }} />
                ) : item.icon ? (
                  <Icon name={item.icon} />
                ) : null}
              </span>
              <span class="ctx-label">{item.label}</span>
              {item.dot && item.checked ? (
                <span class="ctx-check" aria-hidden="true">
                  ✓
                </span>
              ) : null}
              {item.hint ? (
                <span class="ctx-hint" aria-hidden="true">
                  {item.hint}
                </span>
              ) : null}
              {item.badge ? (
                <span class="ctx-badge">
                  <span aria-hidden="true">{item.badge.count}</span>
                  <span class="vh">{item.badge.label}</span>
                </span>
              ) : null}
              {item.items ? <span class="ctx-more" aria-hidden="true" /> : null}
            </>
          )
          // the menu's onKeyDown handles Enter and Space for every item
          return item.checked === undefined ? (
            <div key={`${i}${item.label}`} role="menuitem" tabIndex={-1} {...props}>
              {body}
            </div>
          ) : (
            <div key={`${i}${item.label}`} role="menuitemcheckbox" aria-checked={item.checked} tabIndex={-1} {...props}>
              {body}
            </div>
          )
        })}
      </div>
      {sub !== null && subItem && subItem !== '-' && subItem.items ? (
        <MenuList
          key={sub.index}
          items={subItem.items}
          label={subItem.label}
          at={{ x: sub.rect.right, y: sub.rect.top }}
          parent={sub.rect}
          focusFirst={sub.keyboard}
          onPick={onPick}
          onBack={() => {
            const i = sub.index
            setSub(null)
            ref.current?.querySelector<HTMLElement>(`[data-index="${i}"]`)?.focus()
          }}
        />
      ) : null}
    </>
  )
}

/** What `copyText` says it copied. */
export type Copied = 'Link' | 'Address' | 'Name and address' | 'New address'

const COPIED = {
  Link: ['copied.link', 'copyFailed.link'],
  Address: ['copied.address', 'copyFailed.address'],
  'Name and address': ['copied.nameAndAddress', 'copyFailed.nameAndAddress'],
  'New address': ['copied.newAddress', 'copyFailed.newAddress'],
} as const

/** Writes text to the clipboard and says so. */
export async function copyText(
  text: string,
  notify: (m: string, error?: boolean) => void,
  what: Copied,
): Promise<void> {
  const [done, failed] = COPIED[what]
  try {
    await navigator.clipboard.writeText(text)
    notify(shell.t(done))
  } catch {
    notify(shell.t(failed), true)
  }
}

/** The address of a route inside the app, for "Open in new tab" and "Copy link". */
export const linkTo = (hash: string): string => `${location.origin}${location.pathname}${hash}`

export function openInNewTab(hash: string): void {
  window.open(linkTo(hash), '_blank', 'noopener')
}
