import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import type { Email, Id } from '../../src/webmail/jmap/types.ts'
import { presets, snoozeProblem, untilText } from '../../src/webmail/snooze.ts'
import { snooze } from '../../src/webmail/snooze.i18n.ts'
import { Store } from '../../src/webmail/state/store.ts'
import type { MailModel } from '../../src/webmail/state/mail.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { Dialog } from './dialogs.tsx'
import { dialogs } from './dialogs.i18n.ts'
import { useApp, useStore } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { mail } from './mail.i18n.ts'

/** The picker that is open: the model it acts on and the conversations it snoozes. */
const picker = new Store<{
  readonly open: { readonly id: number; readonly model: MailModel; readonly ids: readonly Id[] } | null
}>({
  open: null,
})
let opened = 0

/** Opens the picker for `ids`, else what the toolbar acts on. Nothing where this account cannot snooze. */
export function openSnooze(model: MailModel, ids: readonly Id[] = model.targets()): void {
  if (ids.length === 0 || model.maxSnooze <= 0) return
  opened += 1
  picker.set({ open: { id: opened, model, ids } })
}

/** The `yyyy-MM-ddTHH:mm` a datetime-local input takes, in local time. */
const localValue = (at: number): string => {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Shows the picker; mount it once, beside the other hosts. */
export function SnoozeHost(): JSX.Element | null {
  const open = useStore(picker, (s) => s.open)
  if (open === null) return null
  // the browser reports a closed dialog a moment late; that report must not close the picker opened since
  const close = (): void => picker.set((s) => (s.open?.id === open.id ? { open: null } : {}))
  return <SnoozeDialog key={open.id} model={open.model} ids={open.ids} onClose={close} />
}

function SnoozeDialog({
  model,
  ids,
  onClose,
}: {
  model: MailModel
  ids: readonly Id[]
  onClose: () => void
}): JSX.Element {
  const t = useT(snooze)
  const d = useT(dialogs)
  const now = model.now()
  const list = useRef<HTMLDivElement>(null)
  const [custom, setCustom] = useState('')
  const at = custom === '' ? Number.NaN : new Date(custom).getTime()
  const problem = custom === '' ? null : snoozeProblem(at, now.getTime(), model.maxSnooze)
  useEffect(() => list.current?.querySelector<HTMLElement>('button')?.focus(), [])
  const choose = (when: number): void => {
    onClose()
    model.snooze(ids, when).catch((err) => model.notify(errorText(err), true))
  }
  // Up and Down walk the choices; Tab still leaves the list for the date field.
  const arrows = (e: KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const buttons = [...(list.current?.querySelectorAll<HTMLElement>('button') ?? [])]
    const at = buttons.indexOf(e.target as HTMLElement)
    if (at < 0) return
    e.preventDefault()
    buttons.at((at + (e.key === 'ArrowDown' ? 1 : -1)) % buttons.length)?.focus()
  }
  return (
    <Dialog title={t('dialog.title')} onClose={onClose}>
      <div class="snooze-options" role="menu" aria-label={t('dialog.title')} ref={list} onKeyDown={arrows}>
        {presets(now).map((p) => (
          <button key={p.id} type="button" role="menuitem" class="snooze-option" onClick={() => choose(p.at)}>
            <span>{p.label}</span>
            <span class="muted">{untilText(p.at, now)}</span>
          </button>
        ))}
      </div>
      <form
        class="snooze-custom"
        onSubmit={(e) => {
          e.preventDefault()
          if (problem === null && !Number.isNaN(at)) choose(at)
        }}
      >
        <label>
          {t('pick.label')}
          <input
            type="datetime-local"
            name="until"
            aria-label={t('pick.input')}
            aria-invalid={problem !== null}
            min={localValue(now.getTime() + 60_000)}
            max={localValue(now.getTime() + model.maxSnooze * 1000)}
            value={custom}
            onInput={(e) => setCustom(e.currentTarget.value)}
          />
        </label>
        {problem === null ? null : (
          <p class="snooze-problem" role="alert">
            {problem}
          </p>
        )}
        <div class="form-foot">
          <button type="button" class="push-right" onClick={onClose}>
            {d('ask.cancel')}
          </button>
          <button type="submit" class="primary" disabled={custom === '' || problem !== null}>
            {t('pick.confirm')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

/**
 * The toolbar's Snooze button, and Unsnooze in the Snoozed folder. Nothing where the account cannot snooze or the
 * folder does not let mail out.
 */
export function SnoozeTools(): JSX.Element | null {
  const t = useT(snooze)
  useT(mail)
  const { model } = useApp()
  const inSnoozed = useStore(model.store, () => model.inSnoozed)
  const allowed = useStore(model.store, () => model.maxSnooze > 0 && model.rights.mayRemoveItems)
  if (!allowed) return null
  const title = (action: string, keys?: string): string =>
    keys === undefined ? action : mail.t('title.withKey', { action, keys })
  return (
    <>
      <button
        type="button"
        class="tool"
        title={title(t('action.snooze'), 'b')}
        aria-keyshortcuts="b"
        onClick={() => openSnooze(model)}
      >
        <Icon name="snooze" />
        <span class="tool-label">{t('action.snooze')}</span>
      </button>
      {inSnoozed ? (
        <button
          type="button"
          class="tool tool-extra"
          title={title(t('action.unsnooze'))}
          onClick={() => {
            model.unsnooze().catch(() => {})
          }}
        >
          <Icon name="undo" />
          <span class="tool-label">{t('action.unsnooze')}</span>
        </button>
      ) : null}
    </>
  )
}

/** Above a snoozed conversation: when it returns, and the way to bring it back now. */
export function SnoozeBanner({ email }: { email: Email | undefined }): JSX.Element | null {
  const t = useT(snooze)
  const { model } = useApp()
  if (email?.snoozed == null) return null
  return (
    <p class="snooze-banner">
      <Icon name="snooze" />
      <span>{t('reader.banner', { when: untilText(Date.parse(email.snoozed.until), model.now()) })}</span>
      <button
        type="button"
        class="link"
        onClick={() => {
          model.unsnooze().catch(() => {})
        }}
      >
        {t('action.unsnooze')}
      </button>
    </p>
  )
}
