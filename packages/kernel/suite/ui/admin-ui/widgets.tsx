import type { ComponentChildren, JSX } from 'preact'
import { useId, useState } from 'preact/hooks'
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

/** `what` is the English noun the call sites passed before they had messages; it goes when the last one passes `message`. */
export function Loading(props: { message: string } | { what: string }): JSX.Element {
  const t = useT(adminCore)
  return (
    <p class="loading muted" role="status">
      {'message' in props ? props.message : t('loading.what', { what: props.what })}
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

export function Card({ title, children }: { title: string; children: ComponentChildren }): JSX.Element {
  const id = useId()
  return (
    <section class="card" aria-labelledby={id}>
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
