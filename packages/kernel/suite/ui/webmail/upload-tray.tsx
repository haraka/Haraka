import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { currentLocale, formatPercent } from 'haraka/i18n'
import { safeText, truncate } from '../../src/webmail/files.ts'
import { formatSize, listDate } from '../../src/webmail/format.ts'
import { type UploadItem, uploadSummary } from '../../src/webmail/state/uploads.ts'
import { uploadText } from '../../src/webmail/state/uploads.i18n.ts'
import { Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { useT } from './i18n.tsx'

const STATE_KEY = {
  queued: 'state.queued',
  uploading: 'state.uploading',
  committing: 'state.committing',
  done: 'state.done',
  conflict: 'state.conflict',
  error: 'state.error',
  refused: 'state.refused',
  canceled: 'state.canceled',
} as const satisfies Readonly<Record<UploadItem['state'], string>>

/** Uploads on every screen: a card on a desktop, a bar on a phone that opens into a sheet. */
export function UploadTray(): JSX.Element | null {
  const { uploads } = useApp()
  const t = useT(uploadText)
  const items = useStore(uploads.store, (s) => s.items)
  const [open, setOpen] = useState(true)
  const [announce, setAnnounce] = useState('')
  const last = useRef(0)
  const running = items.filter((i) => i.state === 'uploading' || i.state === 'committing' || i.state === 'queued')
  const summary = uploadSummary(items)
  // a polite line for screen readers, at most one change every two seconds
  useEffect(() => {
    const now = Date.now()
    if (now - last.current < 2000) {
      const t = setTimeout(() => setAnnounce(summary), 2000 - (now - last.current))
      return () => clearTimeout(t)
    }
    last.current = now
    setAnnounce(summary)
  }, [summary])
  useEffect(() => {
    if (!uploads.active) return
    const warn = (e: BeforeUnloadEvent): void => e.preventDefault()
    addEventListener('beforeunload', warn)
    return () => removeEventListener('beforeunload', warn)
  }, [uploads, running.length])
  if (items.length === 0) return <UploadConflicts />
  return (
    <>
      <section class={`upload-tray${open ? ' open' : ''}`} aria-label={t('tray.label')}>
        <header class="upload-head">
          <button type="button" class="upload-title" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span>{summary}</span>
            <Icon name="down" />
          </button>
          {running.length === 0 ? (
            <button type="button" class="icon-btn" aria-label={t('tray.close')} onClick={() => uploads.clearFinished()}>
              <Icon name="close" />
            </button>
          ) : null}
        </header>
        <div class="vh" aria-live="polite">
          {announce}
        </div>
        {open ? (
          <ul class="upload-list">
            {items.map((i) => (
              <li key={i.id} class={`upload-item ${i.state}`} data-state={i.state}>
                <span class="upload-name" title={safeText(i.name)}>
                  {truncate(safeText(i.name), 60)}
                </span>
                {i.state === 'uploading' || i.state === 'committing' ? (
                  <span
                    class="upload-bar"
                    role="progressbar"
                    aria-label={truncate(safeText(i.name), 60)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.round(i.progress * 100)}
                  >
                    <span class="upload-fill" style={{ width: `${Math.round(i.progress * 100)}%` }} />
                  </span>
                ) : null}
                <span class="upload-state" role={i.state === 'error' || i.state === 'refused' ? 'alert' : undefined}>
                  {i.error ??
                    (i.state === 'uploading' ? formatPercent(currentLocale(), i.progress) : t(STATE_KEY[i.state]))}
                </span>
                {i.state === 'error' ? (
                  <button type="button" class="link" onClick={() => uploads.retry(i.id)}>
                    {t('tray.retry')}
                  </button>
                ) : null}
                {i.state === 'queued' || i.state === 'uploading' || i.state === 'committing' ? (
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label={t('tray.cancel', { name: truncate(safeText(i.name), 40) })}
                    onClick={() => uploads.cancel(i.id)}
                  >
                    <Icon name="close" />
                  </button>
                ) : (
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label={t('tray.dismiss', { name: truncate(safeText(i.name), 40) })}
                    onClick={() => uploads.dismiss(i.id)}
                  >
                    <Icon name="close" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </section>
      <UploadConflicts />
    </>
  )
}

/** A name taken by an upload: the same question as a move that clashes. */
function UploadConflicts(): JSX.Element | null {
  const { uploads, files } = useApp()
  const t = useT(uploadText)
  const items = useStore(uploads.store, (s) => s.items)
  const clashes = items.filter((i) => i.state === 'conflict')
  const [choice, setChoice] = useState<'rename' | 'replace' | 'skip'>('rename')
  const [all, setAll] = useState(false)
  const first = clashes[0]
  if (first === undefined) return null
  return (
    <Dialog
      title={t('conflict.title', { name: truncate(safeText(first.name), 60) })}
      onClose={() => uploads.resolveConflict('skip', true)}
    >
      <form
        class="conflict"
        onSubmit={(e) => {
          e.preventDefault()
          uploads.resolveConflict(choice, all)
          setAll(false)
        }}
      >
        <p class="muted">
          {t('conflict.new', {
            size: formatSize(first.size),
            date: listDate(new Date(first.file.lastModified || Date.now()).toISOString()),
          })}
        </p>
        <fieldset>
          <legend class="vh">{t('conflict.legend')}</legend>
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'rename'} onChange={() => setChoice('rename')} />{' '}
            {t('conflict.keepBoth')}
          </label>
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'replace'} onChange={() => setChoice('replace')} />{' '}
            {t('conflict.replace')}
          </label>
          {choice === 'replace' ? (
            <p class="muted small">{files.canTrash ? t('conflict.toTrash') : t('conflict.deleted')}</p>
          ) : null}
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'skip'} onChange={() => setChoice('skip')} />{' '}
            {t('conflict.skip')}
          </label>
        </fieldset>
        {clashes.length > 1 ? (
          <label class="check">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} />{' '}
            {t('conflict.all', { count: clashes.length - 1 })}
          </label>
        ) : null}
        <div class="form-foot">
          <button type="button" class="push-right" onClick={() => uploads.resolveConflict('skip', true)}>
            {t('conflict.cancelAll')}
          </button>
          <button type="submit" class="primary">
            {t('conflict.continue')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
