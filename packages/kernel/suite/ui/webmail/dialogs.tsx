import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { foldForSearch, folderPath } from '../../src/webmail/folders.ts'
import {
  CALENDAR_SHORTCUTS,
  CONTACTS_SHORTCUTS,
  FILES_SHORTCUTS,
  SHORTCUTS,
  shortcutKeys,
  shortcutLabel,
} from '../../src/webmail/keys.ts'
import { Asker, type ConfirmOptions, type Question, type TextOptions } from '../../src/webmail/state/ask.ts'
import { dialogs } from './dialogs.i18n.ts'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { shell } from './shell.i18n.ts'
import { shortcuts as shortcutsText } from '../../src/webmail/keys.i18n.ts'

export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  palette = false,
}: {
  title: string
  onClose: () => void
  children: JSX.Element | (JSX.Element | null)[] | null
  wide?: boolean
  /** The command palette: no visible heading, and a box that sits near the top. */
  palette?: boolean
}): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current
    const opener = document.activeElement
    if (d !== null && !d.open) d.showModal()
    // The dialog leaves the page with its state, not through close(), so the browser never returns the focus.
    // a key pressed while the dialog was closing may already have moved the focus on
    return () => {
      if (
        opener instanceof HTMLElement &&
        opener.isConnected &&
        (document.activeElement ?? document.body) === document.body
      )
        opener.focus()
    }
  }, [])
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the backdrop click's keyboard equivalent is Escape, which a modal dialog handles natively
    <dialog
      ref={ref}
      class={`dialog${wide ? ' wide' : ''}${palette ? ' palette' : ''}`}
      aria-label={title}
      onClose={onClose}
      onClick={(e) => {
        // A click on the dialog element itself is a click on its backdrop.
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <h2 class={palette ? 'vh' : undefined}>{title}</h2>
      {children}
    </dialog>
  )
}

export function HelpDialog({ onClose }: { onClose: () => void }): JSX.Element {
  const t = useT(dialogs)
  return (
    <Dialog title={t('shortcuts.title')} onClose={onClose}>
      <ShortcutTable />
    </Dialog>
  )
}

export function ShortcutTable(): JSX.Element {
  const t = useT(shell)
  useT(shortcutsText)
  const sections = [
    [t('app.mail'), SHORTCUTS],
    [t('app.calendar'), CALENDAR_SHORTCUTS],
    [t('app.contacts'), CONTACTS_SHORTCUTS],
    [t('app.files'), FILES_SHORTCUTS],
  ] as const
  return (
    <table class="shortcuts">
      {sections.map(([name, list]) => (
        <tbody key={name}>
          <tr>
            <th colSpan={2}>{name}</th>
          </tr>
          {list.map(([keys, , label]) => (
            <tr key={label}>
              <td>
                <kbd>{shortcutKeys(keys)}</kbd>
              </td>
              <td>{shortcutLabel(label)}</td>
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
  const t = useT(dialogs)
  const tree = useStore(model.store, (s) => s.tree)
  const mailboxes = useStore(model.store, (s) => s.mailboxes)
  const current = useStore(model.store, (s) => s.view.mailboxId)
  const [q, setQ] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const wanted = foldForSearch(q)
  const matches = tree
    .filter((n) => n.mailbox.id !== current && n.mailbox.role !== 'snoozed')
    .map((n) => ({ id: n.mailbox.id, path: folderPath(n.mailbox, mailboxes) }))
    .filter((n) => foldForSearch(n.path).includes(wanted))
  const pick = (id: string): void => {
    onClose()
    model.move(model.targets(), id).catch(() => {})
  }
  return (
    <Dialog title={t('move.title')} onClose={onClose}>
      <input
        ref={input}
        type="search"
        aria-label={t('move.folder')}
        placeholder={t('move.placeholder')}
        value={q}
        onInput={(e) => setQ(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && matches[0]) pick(matches[0].id)
          if (e.key === 'Escape') onClose()
        }}
      />
      <ul class="move-list">
        {matches.map((n) => (
          <li key={n.id}>
            <button type="button" class="link" onClick={() => pick(n.id)}>
              {n.path}
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  )
}

export function ToastView(): JSX.Element | null {
  const { model } = useApp()
  const t = useT(dialogs)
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
          {t('toast.undo')}
        </button>
      ) : null}
      <button type="button" class="link" aria-label={t('toast.dismiss')} onClick={() => model.dismissToast(toast.id)}>
        ✕
      </button>
    </div>
  )
}

/** The questions the app asks: `await askConfirm(...)` and `await askText(...)` in the place of `window.confirm` and `window.prompt`. */
export const asker = new Asker()
export const askConfirm = (options: ConfirmOptions): Promise<boolean> => asker.confirm(options)
export const askText = (options: TextOptions): Promise<string | null> => asker.text(options)

/** Shows the question that is open; mount it once, beside the other hosts. */
export function AskHost(): JSX.Element | null {
  const question = useStore(asker.store, (s) => s.current)
  useEffect(() => () => asker.close(), [])
  if (question === null) return null
  return question.kind === 'confirm' ? (
    <ConfirmQuestion key={question.id} q={question} />
  ) : (
    <TextQuestion key={question.id} q={question} />
  )
}

type Asked<K extends Question['kind']> = Extract<Question, { kind: K }>

function ConfirmQuestion({ q }: { q: Asked<'confirm'> }): JSX.Element {
  const t = useT(dialogs)
  const dismiss = (): void => asker.answer(q.id, false)
  return (
    <Dialog title={q.title} onClose={dismiss}>
      {q.message === undefined ? null : <p>{q.message}</p>}
      <div class="form-foot">
        <button type="button" class="push-right" onClick={dismiss}>
          {t('ask.cancel')}
        </button>
        <button type="button" class={q.danger ? 'primary danger' : 'primary'} onClick={() => asker.answer(q.id, true)}>
          {q.confirm}
        </button>
      </div>
    </Dialog>
  )
}

function TextQuestion({ q }: { q: Asked<'text'> }): JSX.Element {
  const t = useT(dialogs)
  const [text, setText] = useState(q.initial ?? '')
  const dismiss = (): void => asker.answer(q.id, null)
  return (
    <Dialog title={q.title} onClose={dismiss}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          asker.answer(q.id, text)
        }}
      >
        <label>
          {q.label}
          <input
            type="text"
            name="answer"
            value={text}
            placeholder={q.placeholder}
            onInput={(e) => setText(e.currentTarget.value)}
          />
        </label>
        <div class="form-foot">
          <button type="button" class="push-right" onClick={dismiss}>
            {t('ask.cancel')}
          </button>
          <button type="submit" class="primary" disabled={text.trim() === ''}>
            {q.confirm}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
