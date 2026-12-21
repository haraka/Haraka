import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { safeText, truncate } from '../../src/webmail/files.ts'
import { formatSize, listDate } from '../../src/webmail/format.ts'
import type { FileNode, FileNodeRights } from '../../src/webmail/jmap/types.ts'
import type { ConflictChoice, ConflictPrompt, Crumb } from '../../src/webmail/state/files.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { Dialog } from './dialogs.tsx'
import { type FilesDialog, closeFilesDialog, filesUi } from './files-ui.ts'
import { useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'

/** "Move to…" and "Copy to…": the folders of the account, one level at a time, starting where the user is. */
export function MoveToDialog({ mode, ids }: { mode: 'move' | 'copy'; ids: readonly string[] }): JSX.Element {
  const { files } = useApp()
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
  const verb = mode === 'move' ? 'Move' : 'Copy'
  const go = (): void => {
    closeFilesDialog()
    const name = target?.name ?? ''
    const done = mode === 'move' ? files.move(ids, at, name) : files.copy(ids, at, name)
    done.catch((err) => files.notify(errorText(err), true))
  }
  return (
    <Dialog title={`${verb} ${ids.length === 1 ? 'item' : `${ids.length} items`} to…`} onClose={closeFilesDialog} wide>
      <section class="files-picker">
        <nav aria-label="Location" class="files-crumbs picker-crumbs">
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
        <ul class="move-list picker-list" aria-label="Folders">
          {view === null ? <li class="muted">Loading…</li> : null}
          {view?.folders.length === 0 ? <li class="muted">No folders here.</li> : null}
          {view?.folders.map((f) => {
            const refused = moving.has(f.id)
            return (
              <li key={f.id}>
                <button
                  type="button"
                  class="link picker-folder"
                  disabled={refused}
                  title={refused ? 'An item cannot go into itself' : undefined}
                  onClick={() => setAt(f.id)}
                >
                  <Icon name="folder" />
                  <span class="picker-name">{safeText(f.name)}</span>
                  {f.myRights?.mayAddChildren === false ? <Icon name="lock" label="You cannot add here" /> : null}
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
              aria-label="New folder name"
              value={naming}
              ref={(el) => el?.focus()}
              onInput={(e) => setNaming(e.currentTarget.value)}
            />
            <button type="submit">Create</button>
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
          <button type="button" disabled={!mayAdd} onClick={() => setNaming('Untitled folder')}>
            New folder
          </button>
          <button type="button" class="push-right" onClick={closeFilesDialog}>
            Cancel
          </button>
          <button
            type="button"
            class="primary"
            disabled={!mayAdd || same || view === null}
            title={same ? 'The items are already here' : mayAdd ? undefined : 'You cannot add items here'}
            onClick={go}
          >
            {verb} here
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
  const [choice, setChoice] = useState<ConflictChoice>('rename')
  const [all, setAll] = useState(false)
  const existing = prompt.existing
  const folder = existing?.['@type'] === 'Directory'
  const name = truncate(safeText(prompt.name), 60)
  const replaceOk = prompt.canReplace
  return (
    <Dialog
      title={`${folder ? 'A folder' : 'A file'} named “${name}” already exists`}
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
            Existing:{' '}
            {[
              existing.size == null ? null : formatSize(existing.size),
              existing.modified ? listDate(existing.modified) : null,
            ]
              .filter(Boolean)
              .join(' · ') || 'a folder'}
          </p>
        ) : null}
        {prompt.incoming ? <p class="muted">New: {incomingText(prompt.incoming) || 'this item'}</p> : null}
        <fieldset>
          <legend class="vh">What to do</legend>
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'rename'} onChange={() => setChoice('rename')} />{' '}
            Keep both
          </label>
          <label class="check conflict-choice">
            <input
              type="radio"
              name="conflict"
              disabled={!replaceOk}
              checked={choice === 'replace'}
              onChange={() => setChoice('replace')}
            />{' '}
            Replace
          </label>
          {choice === 'replace' ? (
            <p class="muted small">
              {folder ? 'Replaces a folder and everything in it. ' : ''}
              {prompt.toTrash ? 'The old item goes to the Trash.' : 'The old item is deleted for good.'}
            </p>
          ) : null}
          <label class="check conflict-choice">
            <input type="radio" name="conflict" checked={choice === 'skip'} onChange={() => setChoice('skip')} /> Skip
          </label>
        </fieldset>
        {prompt.remaining > 0 ? (
          <label class="check">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.currentTarget.checked)} /> Do this for the
            next {prompt.remaining} {prompt.remaining === 1 ? 'conflict' : 'conflicts'}
          </label>
        ) : null}
        <div class="form-foot">
          <button type="button" class="push-right" onClick={() => onChoose('cancel', false)}>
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
  if (dialog.kind === 'destroy') {
    const one = dialog.names.length === 1
    const what = one ? `“${truncate(safeText(dialog.names[0] ?? ''), 60)}”` : `${dialog.ids.length} items`
    return (
      <Dialog title={`Delete ${what}?`} onClose={closeFilesDialog}>
        <p>{dialog.sharee ? 'Only the owner may be able to get it back.' : 'It cannot be restored.'}</p>
        <div class="form-foot">
          <button type="button" class="push-right" onClick={closeFilesDialog}>
            Cancel
          </button>
          <button type="button" class="danger" ref={focus} onClick={() => run(() => files.destroy(dialog.ids))}>
            Delete
          </button>
        </div>
      </Dialog>
    )
  }
  if (dialog.kind === 'empty')
    return (
      <Dialog title="Empty the Trash?" onClose={closeFilesDialog}>
        <p>
          Delete {dialog.count === 1 ? 'the 1 item' : `the ${dialog.count} items`} in the Trash for good? It cannot be
          restored.
        </p>
        <div class="form-foot">
          <button type="button" class="push-right" onClick={closeFilesDialog}>
            Cancel
          </button>
          <button type="button" class="danger" onClick={() => run(() => files.emptyTrash())}>
            Empty the Trash
          </button>
        </div>
      </Dialog>
    )
  return (
    <Dialog title="Not enough storage" onClose={closeFilesDialog}>
      <p>
        {dialog.fits.length + dialog.left.length} files need more space than is left ({formatSize(dialog.free)}).
      </p>
      <div class="form-foot">
        <button type="button" class="push-right" onClick={closeFilesDialog}>
          Cancel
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
            Upload what fits ({dialog.fits.length})
          </button>
        ) : null}
      </div>
    </Dialog>
  )
}
