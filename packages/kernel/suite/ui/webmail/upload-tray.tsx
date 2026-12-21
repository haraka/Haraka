import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { safeText, truncate } from '../../src/webmail/files.ts'
import { formatSize, listDate } from '../../src/webmail/format.ts'
import type { UploadItem } from '../../src/webmail/state/uploads.ts'
import { Dialog } from './dialogs.tsx'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'

const LABEL: Readonly<Record<UploadItem['state'], string>> = {
  queued: 'Waiting',
  uploading: 'Uploading',
  committing: 'Adding',
  done: 'Added',
  conflict: 'Name taken',
  error: 'Failed',
  refused: 'Not uploaded',
  canceled: 'Canceled',
}

/** Uploads on every screen: a card on a desktop, a bar on a phone that opens into a sheet. */
export function UploadTray(): JSX.Element | null {
  const { uploads } = useApp()
  const items = useStore(uploads.store, (s) => s.items)
  const [open, setOpen] = useState(true)
  const [announce, setAnnounce] = useState('')
  const last = useRef(0)
  const running = items.filter((i) => i.state === 'uploading' || i.state === 'committing' || i.state === 'queued')
  const done = items.filter((i) => i.state === 'done').length
  const failed = items.filter((i) => i.state === 'error' || i.state === 'refused').length
  const share =
    items.length === 0 ? 0 : items.reduce((n, i) => n + (i.state === 'done' ? 1 : i.progress), 0) / items.length
  const waiting = items.filter((i) => i.state === 'conflict').length
  const summary =
    waiting > 0
      ? `${waiting} ${waiting === 1 ? 'file needs' : 'files need'} your answer`
      : running.length > 0
        ? `Uploading ${Math.min(done + 1, items.length)} of ${items.length} · ${Math.round(share * 100)}%`
        : failed > 0
          ? `${failed} could not be uploaded`
          : `Uploaded ${done} ${done === 1 ? 'file' : 'files'}`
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
      <section class={`upload-tray${open ? ' open' : ''}`} aria-label="Uploads">
        <header class="upload-head">
          <button type="button" class="upload-title" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span>{summary}</span>
            <Icon name="down" />
          </button>
          {running.length === 0 ? (
            <button
              type="button"
              class="icon-btn"
              aria-label="Close the upload list"
              onClick={() => uploads.clearFinished()}
            >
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
                  {i.error ?? (i.state === 'uploading' ? `${Math.round(i.progress * 100)}%` : LABEL[i.state])}
                </span>
                {i.state === 'error' ? (
                  <button type="button" class="link" onClick={() => uploads.retry(i.id)}>
                    Retry
                  </button>
                ) : null}
                {i.state === 'queued' || i.state === 'uploading' || i.state === 'committing' ? (
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label={`Cancel ${truncate(safeText(i.name), 40)}`}
                    onClick={() => uploads.cancel(i.id)}
                  >
                    <Icon name="close" />
                  </button>
                ) : (
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label={`Dismiss ${truncate(safeText(i.name), 40)}`}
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
  const items = useStore(uploads.store, (s) => s.items)
  const clashes = items.filter((i) => i.state === 'conflict')
  const [choice, setChoice] = useState<'rename' | 'replace' | 'skip'>('rename')
  const [all, setAll] = useState(false)
  const first = clashes[0]
  if (first === undefined) return null
  return (
    <Dialog
      title={`A file named “${truncate(safeText(first.name), 60)}” already exists`}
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
          New: {formatSize(first.size)} · {listDate(new Date(first.file.lastModified || Date.now()).toISOString())}
        </p>
        <fieldset>
          <legend class="vh">What to do</legend>
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'rename'} onChange={() => setChoice('rename')} />{' '}
            Keep both
          </label>
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'replace'} onChange={() => setChoice('replace')} />{' '}
            Replace
          </label>
          {choice === 'replace' ? (
            <p class="muted small">
              {files.canTrash ? 'The old file goes to the Trash.' : 'The old file is deleted for good.'}
            </p>
          ) : null}
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'skip'} onChange={() => setChoice('skip')} /> Skip
          </label>
        </fieldset>
        {clashes.length > 1 ? (
          <label class="check">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} /> Do this for the
            next {clashes.length - 1} {clashes.length === 2 ? 'conflict' : 'conflicts'}
          </label>
        ) : null}
        <div class="form-foot">
          <button type="button" class="push-right" onClick={() => uploads.resolveConflict('skip', true)}>
            Cancel all
          </button>
          <button type="submit" class="primary">
            Continue
          </button>
        </div>
      </form>
    </Dialog>
  )
}
