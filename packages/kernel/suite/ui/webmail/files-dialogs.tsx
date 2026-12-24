import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { safeText, truncate } from '../../src/webmail/files.ts'
import { filesText } from '../../src/webmail/files.i18n.ts'
import { formatSize, listDate } from '../../src/webmail/format.ts'
import type { FileNode, FileNodeRights } from '../../src/webmail/jmap/types.ts'
import type { ConflictChoice, ConflictPrompt, Crumb } from '../../src/webmail/state/files.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { Dialog } from './dialogs.tsx'
import { type FilesDialog, closeFilesDialog, filesUi } from './files-ui.ts'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { useT } from './i18n.tsx'

/** "Move to…" and "Copy to…": the folders of the account, one level at a time, starting where the user is. */
export function MoveToDialog({ mode, ids }: { mode: 'move' | 'copy'; ids: readonly string[] }): JSX.Element {
  const { files } = useApp()
  const t = useT(filesText)
  const here = files.folderId
  const [at, setAt] = useState<string | null>(here)
  const [view, setView] = useState<{
    path: readonly Crumb[]
    folders: readonly FileNode[]
    rights: FileNodeRights | null
  } | null>(null)
  const [error, setError] = useState('')
  const [naming, setNaming] = useState<string | null>(null)
  const [nameError, setNameError] = useState('')
  const limits = files.limits
  useEffect(() => {
    setView(null)
    files
      .listFolders(at)
      .then(setView)
      .catch((err) => setError(errorText(err)))
  }, [at, files])
  const moving = new Set(ids)
  const target = view?.path.at(-1)
  const mayAdd = at === null ? limits.mayCreateTopLevelFileNode : view?.rights?.mayAddChildren === true
  const same = mode === 'move' && at === here
  const go = (): void => {
    closeFilesDialog()
    const name = target?.name ?? ''
    const done = mode === 'move' ? files.move(ids, at, name) : files.copy(ids, at, name)
    done.catch((err) => files.notify(errorText(err), true))
  }
  return (
    <Dialog
      title={t(mode === 'move' ? 'picker.move.title' : 'picker.copy.title', { count: ids.length })}
      onClose={closeFilesDialog}
      wide
    >
      <section class="files-picker">
        <nav aria-label={t('picker.location')} class="files-crumbs picker-crumbs">
          <ol>
            {(view?.path ?? []).map((c, i, all) => (
              <li key={c.id ?? 'root'} class="files-crumb">
                {i === all.length - 1 ? (
                  <span aria-current="page">{safeText(c.name)}</span>
                ) : (
                  <button type="button" class="link" onClick={() => setAt(c.id)}>
                    {safeText(c.name)}
                  </button>
                )}
              </li>
            ))}
          </ol>
        </nav>
        <ul class="move-list picker-list" aria-label={t('picker.folders')}>
          {view === null ? <li class="muted">{t('picker.loading')}</li> : null}
          {view?.folders.length === 0 ? <li class="muted">{t('picker.noFolders')}</li> : null}
          {view?.folders.map((f) => {
            const refused = moving.has(f.id)
            return (
              <li key={f.id}>
                <button
                  type="button"
                  class="link picker-folder"
                  disabled={refused}
                  title={refused ? t('picker.itself') : undefined}
                  onClick={() => setAt(f.id)}
                >
                  <Icon name="folder" />
                  <span class="picker-name">{safeText(f.name)}</span>
                  {f.myRights?.mayAddChildren === false ? <Icon name="lock" label={t('picker.cannotAdd')} /> : null}
                  <Icon name="back" />
                </button>
              </li>
            )
          })}
        </ul>
        {naming !== null ? (
          <form
            class="picker-new"
            onSubmit={(e) => {
              e.preventDefault()
              files.createFolderIn(at, naming).then((r) => {
                if (r.ok) {
                  setNaming(null)
                  setNameError('')
                  files.listFolders(at).then(setView, () => {})
                } else setNameError(r.reason)
              })
            }}
          >
            <input
              aria-label={t('picker.newName')}
              value={naming}
              ref={(el) => el?.focus()}
              onInput={(e) => setNaming(e.currentTarget.value)}
            />
            <button type="submit">{t('action.create')}</button>
            {nameError ? (
              <p class="error" role="alert">
                {nameError}
              </p>
            ) : null}
          </form>
        ) : null}
        {error ? (
          <p class="error" role="alert">
            {error}
          </p>
        ) : null}
        <div class="form-foot">
          <button type="button" disabled={!mayAdd} onClick={() => setNaming(t('folder.untitled'))}>
            {t('action.newFolder')}
          </button>
          <button type="button" class="push-right" onClick={closeFilesDialog}>
            {t('action.cancel')}
          </button>
          <button
            type="button"
            class="primary"
            disabled={!mayAdd || same || view === null}
            title={same ? t('picker.alreadyHere') : mayAdd ? undefined : t('picker.cannotAddItems')}
            onClick={go}
          >
            {t(mode === 'move' ? 'picker.move.here' : 'picker.copy.here')}
          </button>
        </div>
      </section>
    </Dialog>
  )
}

const incomingText = (i: ConflictPrompt['incoming']): string =>
  i === null
    ? ''
    : [i.size === null ? null : formatSize(i.size), i.modified === null ? null : listDate(i.modified)]
        .filter(Boolean)
        .join(' · ')

/** A name that is taken: keep both, replace or skip, for this item or for the rest (draft-ietf-jmap-filenode §3.4). */
export function ConflictDialog({
  prompt,
  onChoose,
}: {
  prompt: ConflictPrompt
  onChoose: (choice: ConflictChoice | 'cancel', all: boolean) => void
}): JSX.Element {
  const t = useT(filesText)
  const [choice, setChoice] = useState<ConflictChoice>('rename')
  const [all, setAll] = useState(false)
  const existing = prompt.existing
  const folder = existing?.['@type'] === 'Directory'
  const name = truncate(safeText(prompt.name), 60)
  const replaceOk = prompt.canReplace
  return (
    <Dialog
      title={t(folder ? 'conflict.title.folder' : 'conflict.title.file', { name })}
      onClose={() => onChoose('cancel', false)}
    >
      <form
        class="conflict"
        onSubmit={(e) => {
          e.preventDefault()
          onChoose(choice, all)
        }}
      >
        {existing ? (
          <p class="muted">
            {t('conflict.existing', {
              details:
                [
                  existing.size == null ? null : formatSize(existing.size),
                  existing.modified ? listDate(existing.modified) : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || t('conflict.existing.folder'),
            })}
          </p>
        ) : null}
        {prompt.incoming ? (
          <p class="muted">
            {t('conflict.incoming', { details: incomingText(prompt.incoming) || t('conflict.incoming.unknown') })}
          </p>
        ) : null}
        <fieldset>
          <legend class="vh">{t('conflict.legend')}</legend>
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'rename'} onChange={() => setChoice('rename')} />{' '}
            {t('conflict.keepBoth')}
          </label>
          <label class="check conflict-choice">
            <input
              type="radio"
              name="conflict"
              disabled={!replaceOk}
              checked={choice === 'replace'}
              onChange={() => setChoice('replace')}
            />{' '}
            {t('conflict.replace')}
          </label>
          {choice === 'replace' ? (
            <p class="muted small">
              {[
                folder ? t('conflict.replace.folder') : null,
                prompt.toTrash ? t('conflict.replace.toTrash') : t('conflict.replace.deleted'),
              ]
                .filter(Boolean)
                .join(' ')}
            </p>
          ) : null}
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'skip'} onChange={() => setChoice('skip')} />{' '}
            {t('conflict.skip')}
          </label>
        </fieldset>
        {prompt.remaining > 0 ? (
          <label class="check">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} />{' '}
            {t('conflict.all', { count: prompt.remaining })}
          </label>
        ) : null}
        <div class="form-foot">
          <button type="button" class="push-right" onClick={() => onChoose('cancel', false)}>
            {t('action.cancelAll')}
          </button>
          <button type="submit" class="primary">
            {t('action.continue')}
          </button>
        </div>
      </form>
    </Dialog>
  )
}

/** Delete for good, empty the Trash, and the upload quota question. */
export function ConfirmDialogs(): JSX.Element | null {
  const { files } = useApp()
  const dialog = useStore(filesUi, (s) => s.dialog)
  const ref = useRef<HTMLButtonElement>(null)
  if (dialog === null) return null
  if (dialog.kind === 'move' || dialog.kind === 'copy') return <MoveToDialog mode={dialog.kind} ids={dialog.ids} />
  const run = (work: () => Promise<unknown>): void => {
    closeFilesDialog()
    work().catch((err) => files.notify(errorText(err), true))
  }
  return <Confirm dialog={dialog} run={run} focus={ref} />
}

function Confirm({
  dialog,
  run,
  focus,
}: {
  dialog: Exclude<FilesDialog, { kind: 'move' } | { kind: 'copy' }>
  run: (work: () => Promise<unknown>) => void
  focus: { current: HTMLButtonElement | null }
}): JSX.Element {
  const { files } = useApp()
  const t = useT(filesText)
  if (dialog.kind === 'destroy') {
    const title =
      dialog.names.length === 1
        ? t('confirm.destroy.one', { name: truncate(safeText(dialog.names[0] ?? ''), 60) })
        : t('confirm.destroy.many', { count: dialog.ids.length })
    return (
      <Dialog title={title} onClose={closeFilesDialog}>
        <p>{dialog.sharee ? t('confirm.destroy.shared') : t('confirm.destroy.final')}</p>
        <div class="form-foot">
          <button type="button" class="push-right" onClick={closeFilesDialog}>
            {t('action.cancel')}
          </button>
          <button type="button" class="danger" ref={focus} onClick={() => run(() => files.destroy(dialog.ids))}>
            {t('action.delete')}
          </button>
        </div>
      </Dialog>
    )
  }
  if (dialog.kind === 'empty')
    return (
      <Dialog title={t('confirm.empty.title')} onClose={closeFilesDialog}>
        <p>{t('confirm.empty.body', { count: dialog.count })}</p>
        <div class="form-foot">
          <button type="button" class="push-right" onClick={closeFilesDialog}>
            {t('action.cancel')}
          </button>
          <button type="button" class="danger" onClick={() => run(() => files.emptyTrash())}>
            {t('confirm.empty.button')}
          </button>
        </div>
      </Dialog>
    )
  return (
    <Dialog title={t('confirm.quota.title')} onClose={closeFilesDialog}>
      <p>
        {t('confirm.quota.body', { count: dialog.fits.length + dialog.left.length, free: formatSize(dialog.free) })}
      </p>
      <div class="form-foot">
        <button type="button" class="push-right" onClick={closeFilesDialog}>
          {t('action.cancel')}
        </button>
        {dialog.fits.length > 0 ? (
          <button
            type="button"
            class="primary"
            onClick={() => {
              closeFilesDialog()
              dialog.onFit()
            }}
          >
            {t('confirm.quota.fit', { count: dialog.fits.length })}
          </button>
        ) : null}
      </div>
    </Dialog>
  )
}
