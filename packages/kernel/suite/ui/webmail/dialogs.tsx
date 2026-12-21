import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { CALENDAR_SHORTCUTS, CONTACTS_SHORTCUTS, FILES_SHORTCUTS, SHORTCUTS } from '../../src/webmail/keys.ts'
import { useApp, useStore } from './hooks.ts'

export function Dialog({
  title,
  onClose,
  children,
  wide = false,
}: {
  title: string
  onClose: () => void
  children: JSX.Element | (JSX.Element | null)[] | null
  wide?: boolean
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    if (d !== null && !d.open) d.showModal()
  }, [])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop click's keyboard equivalent is Escape, which a modal dialog handles natively
    <dialog
      ref={ref}
      class={`dialog${wide ? ' wide' : ''}`}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => {
        // A click on the dialog element itself is a click on its backdrop.
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <h2>{title}</h2>
      {children}
    </dialog>
  )
}

export function HelpDialog({ onClose }: { onClose: () => void }): JSX.Element {
  return (
    <Dialog title="Keyboard shortcuts" onClose={onClose}>
      <ShortcutTable />
    </Dialog>
  )
}

export function ShortcutTable(): JSX.Element {
  const sections = [
    ['Mail', SHORTCUTS],
    ['Calendar', CALENDAR_SHORTCUTS],
    ['Contacts', CONTACTS_SHORTCUTS],
    ['Files', FILES_SHORTCUTS],
  ] as const
  return (
    <table class="shortcuts">
      {sections.map(([name, list]) => (
        <tbody key={name}>
          <tr>
            <th colSpan={2}>{name}</th>
          </tr>
          {list.map(([keys, , label]) => (
            <tr key={keys}>
              <td>
                <kbd>{keys}</kbd>
              </td>
              <td>{label}</td>
            </tr>
          ))}
        </tbody>
      ))}
    </table>
  )
}

/** `m`: type to filter folders, Enter moves to the first match. */
export function MoveDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const { model } = useApp()
  const tree = useStore(model.store, (s) => s.tree)
  const current = useStore(model.store, (s) => s.view.mailboxId)
  const [q, setQ] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const matches = tree.filter((t) => t.mailbox.id !== current && t.path.toLowerCase().includes(q.toLowerCase()))
  const pick = (id: string): void => {
    onClose()
    model.move(model.targets(), id).catch(() => {})
  }
  return (
    <Dialog title="Move to folder" onClose={onClose}>
      <input
        ref={input}
        type="search"
        aria-label="Folder"
        placeholder="Folder name"
        value={q}
        onInput={(e) => setQ(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && matches[0]) pick(matches[0].mailbox.id)
          if (e.key === 'Escape') onClose()
        }}
      />
      <ul class="move-list">
        {matches.map((t) => (
          <li key={t.mailbox.id}>
            <button type="button" class="link" onClick={() => pick(t.mailbox.id)}>
              {t.path}
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  )
}

export function ToastView(): JSX.Element | null {
  const { model } = useApp()
  const toast = useStore(model.store, (s) => s.toast)
  useEffect(() => {
    if (toast === null) return
    const t = setTimeout(() => model.dismissToast(toast.id), toast.undo ? 8000 : 4000)
    return () => clearTimeout(t)
  }, [toast, model])
  if (toast === null) return null
  return (
    <div class={`toast${toast.error ? ' error' : ''}`} role="status" aria-live="polite">
      <span>{toast.message}</span>
      {toast.undo ? (
        <button
          type="button"
          class="link"
          onClick={() => {
            model.dismissToast(toast.id)
            toast.undo?.()
          }}
        >
          Undo
        </button>
      ) : null}
      <button type="button" class="link" aria-label="Dismiss" onClick={() => model.dismissToast(toast.id)}>
        ✕
      </button>
    </div>
  )
}
