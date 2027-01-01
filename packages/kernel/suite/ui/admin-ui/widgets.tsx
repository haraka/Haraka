import type { ComponentChildren, JSX } from 'preact'
import { useId, useRef, useState } from 'preact/hooks'
import { adminCore } from './core.i18n.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'

export function ErrorText({ error }: { error: string | null | undefined }): JSX.Element | null {
  if (!error) return null
  return (
    <p class="error" role="alert">
      {error}
    </p>
  )
}

export function Loading({ message }: { message: string }): JSX.Element {
  return (
    <p class="loading muted" role="status">
      {message}
    </p>
  )
}

/** Copies `text` and says so; `label` names what is copied for screen readers. */
export function CopyButton({ text, label }: { text: string; label: string }): JSX.Element {
  const t = useT(adminCore)
  const [done, setDone] = useState<'copied' | 'failed' | null>(null)
  const copy = (): void => {
    const show = (result: 'copied' | 'failed') => {
      setDone(result)
      setTimeout(() => setDone(null), 1500)
    }
    navigator.clipboard.writeText(text).then(
      () => show('copied'),
      () => show('failed'),
    )
  }
  return (
    <button
      type="button"
      class={done === 'copied' ? 'ghost small copy-btn copied' : 'ghost small copy-btn'}
      aria-label={t('copy.label', { name: label })}
      onClick={copy}
    >
      <Icon name={done === 'copied' ? 'check' : 'copy'} />
      <span>{done === 'copied' ? t('copy.done') : done === 'failed' ? t('copy.failed') : t('copy.action')}</span>
    </button>
  )
}

/** A destructive action asks once inline: the first click shows Confirm/Cancel. */
export function ConfirmButton({
  label,
  confirm,
  onConfirm,
  disabled,
  class: cls,
}: {
  label: string
  /** The question, e.g. `Delete example.com?` */
  confirm: string
  onConfirm: () => void | Promise<unknown>
  disabled?: boolean
  class?: string
}): JSX.Element {
  const t = useT(adminCore)
  const [asking, setAsking] = useState(false)
  if (!asking)
    return (
      <button type="button" class={cls ?? 'danger small'} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    )
  return (
    <span class="confirm">
      <span class="confirm-prompt">{confirm}</span>
      <span class="confirm-actions">
        <button
          type="button"
          class="danger-solid small"
          onClick={async () => {
            setAsking(false)
            await onConfirm()
          }}
        >
          {t('action.confirm')}
        </button>
        <button type="button" class="small" onClick={() => setAsking(false)}>
          {t('action.cancel')}
        </button>
      </span>
    </span>
  )
}

export function Badge({ kind, children }: { kind: string; children: ComponentChildren }): JSX.Element {
  return <span class={`badge badge-${kind}`}>{children}</span>
}

export function Page({
  title,
  actions,
  children,
}: {
  title: string
  actions?: ComponentChildren
  children: ComponentChildren
}): JSX.Element {
  return (
    <section class="page" aria-labelledby="page-title">
      <header class="page-head">
        <h1 id="page-title" tabIndex={-1}>
          {title}
        </h1>
        {actions ? <div class="page-actions">{actions}</div> : null}
      </header>
      {children}
    </section>
  )
}

export function Card({
  title,
  id: anchor,
  children,
}: {
  title: string
  /** For a link that scrolls to the card. */
  id?: string
  children: ComponentChildren
}): JSX.Element {
  const id = useId()
  return (
    <section id={anchor} class="card" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      {children}
    </section>
  )
}

/** Tables scroll sideways on narrow screens instead of squeezing their columns. */
export function Table({ label, children }: { label: string; children: ComponentChildren }): JSX.Element {
  return (
    <div class="table-wrap">
      <table aria-label={label}>{children}</table>
    </div>
  )
}

/** Detail-view breadcrumb trail (`Parent / Current`), preserving the back link's accessible name. */
export function Breadcrumb({
  parent,
  href,
  label,
  current,
  mono,
}: {
  parent: string
  href: string
  /** Optional accessible name for the parent link when tests or screen readers expect a fuller label. */
  label?: string
  current: string
  mono?: boolean
}): JSX.Element {
  const t = useT(adminCore)
  return (
    <nav class="breadcrumb" aria-label={t('breadcrumb.label')}>
      <a class="back-link" href={href} aria-label={label}>
        {parent}
      </a>
      <span class="crumb-sep" aria-hidden="true">
        /
      </span>
      <span class={mono ? 'crumb-current mono' : 'crumb-current'} aria-current="page">
        {current}
      </span>
    </nav>
  )
}

export interface TabItem {
  readonly id: string
  readonly label: string
  readonly href: string
}

/** The id of the panel a {@link Tabs} bar controls: the caller gives it to the one `role="tabpanel"` element. */
export const tabPanelId = 'tab-panel'

/**
 * Links with the tab pattern (WAI-ARIA APG): each tab has its own address, so the browser's back button and a
 * copied link reach it. The selected tab is the one in the tab order; the arrow keys, Home and End move to
 * another.
 */
export function Tabs({
  label,
  tabs,
  selected,
  onSelect,
}: {
  label: string
  tabs: readonly TabItem[]
  selected: string
  onSelect?: (href: string) => void
}): JSX.Element {
  const list = useRef<HTMLDivElement>(null)
  const move = (e: KeyboardEvent): void => {
    // from the focused tab: the selection follows the address, a moment after the last key
    const links = [...(list.current?.querySelectorAll<HTMLAnchorElement>('[role=tab]') ?? [])]
    const at = links.indexOf(document.activeElement as HTMLAnchorElement)
    if (at < 0) return
    const to =
      e.key === 'ArrowRight'
        ? (at + 1) % tabs.length
        : e.key === 'ArrowLeft'
          ? (at - 1 + tabs.length) % tabs.length
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? tabs.length - 1
              : -1
    if (to < 0) return
    e.preventDefault()
    links[to]?.focus()
    links[to]?.click()
  }
  return (
    <div class="tabs" role="tablist" aria-label={label} ref={list} onKeyDown={move}>
      {tabs.map((tab) => (
        <a
          key={tab.id}
          id={`tab-${tab.id}`}
          role="tab"
          href={tab.href}
          aria-selected={tab.id === selected}
          aria-controls={tabPanelId}
          tabIndex={tab.id === selected ? 0 : -1}
          onClick={() => onSelect?.(tab.href)}
        >
          {tab.label}
        </a>
      ))}
    </div>
  )
}

/** Calm centered empty state for tables and list cards. */
export function EmptyState({
  icon,
  title,
  detail,
  inline,
}: {
  icon: import('./icons.tsx').IconName
  title: string
  detail?: string
  inline?: boolean
}): JSX.Element {
  return (
    <div class={inline ? 'empty-state empty-state-inline' : 'empty-state'}>
      <Icon name={icon} class="empty-icon" />
      <p class="empty-title">{title}</p>
      {detail ? <p class="empty-detail">{detail}</p> : null}
    </div>
  )
}
