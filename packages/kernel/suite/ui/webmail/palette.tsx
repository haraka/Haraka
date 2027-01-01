import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { shortcuts as shortcutsText } from '../../src/webmail/keys.i18n.ts'
import { parseRecent, rank, recentOf, remember } from '../../src/webmail/palette.ts'
import { type CommandEnv, commands, type PaletteCommand } from './commands.ts'
import { Dialog } from './dialogs.tsx'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { palette } from './palette.i18n.ts'
import { settingsText } from './settings.i18n.ts'
import { shell } from './shell.i18n.ts'

const RECENT_KEY = 'webmail.palette.recent'

interface Section {
  readonly id: string
  readonly heading: string | null
  readonly items: readonly PaletteCommand[]
}

/** With no query: the recent commands, then the rest under their groups. With one: the ranked matches in a single list. */
function sections(all: readonly PaletteCommand[], recent: readonly string[], query: string, label: string): Section[] {
  if (query.trim() !== '') return [{ id: 'found', heading: null, items: rank(all, query) }]
  const last = recentOf(all, recent)
  const shown = new Set(last.map((c) => c.id))
  const groups = new Map<string, PaletteCommand[]>()
  for (const c of all) if (!shown.has(c.id)) groups.set(c.group, [...(groups.get(c.group) ?? []), c])
  return [
    ...(last.length > 0 ? [{ id: 'recent', heading: label, items: last }] : []),
    ...[...groups].map(([heading, items]) => ({ id: `group-${heading}`, heading, items })),
  ]
}

/** Ctrl+K: type to find a command, the arrows and Enter to run it. The commands are listed in commands.ts. */
export function Palette({
  env,
  onClose,
  onRun,
}: {
  env: CommandEnv
  onClose: () => void
  /** Closes the palette and then runs the command, so the focus it may set is not taken back by the dialog. */
  onRun: (run: () => unknown) => void
}): JSX.Element {
  const t = useT(palette)
  useT(shell)
  useT(settingsText)
  useT(shortcutsText)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [recent] = useState(() => parseRecent(localStorage.getItem(RECENT_KEY)))
  const input = useRef<HTMLInputElement>(null)
  const all = commands(env)
  const shown = sections(all, recent, query, t('recent'))
  const flat = shown.flatMap((s) => s.items)
  const at = Math.min(active, Math.max(0, flat.length - 1))
  const option = (i: number): string => `palette-option-${i}`
  useEffect(() => input.current?.focus(), [])
  useEffect(() => {
    document.getElementById(option(at))?.scrollIntoView({ block: 'nearest' })
  }, [at, flat.length])

  const choose = (command: PaletteCommand | undefined): void => {
    if (command === undefined) return
    localStorage.setItem(RECENT_KEY, JSON.stringify(remember(recent, command.id)))
    onRun(() => command.run())
  }
  const move = (to: number): void => setActive((to + flat.length) % Math.max(1, flat.length))

  let index = -1
  return (
    <Dialog title={t('title')} onClose={onClose} palette>
      <input
        ref={input}
        type="text"
        role="combobox"
        class="palette-input"
        aria-label={t('title')}
        aria-expanded="true"
        aria-controls="palette-list"
        aria-autocomplete="list"
        aria-activedescendant={flat.length > 0 ? option(at) : undefined}
        placeholder={t('input')}
        autocomplete="off"
        autocapitalize="off"
        spellcheck={false}
        value={query}
        onInput={(e) => {
          setQuery(e.currentTarget.value)
          setActive(0)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            move(at + 1)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            move(at - 1)
          } else if (e.key === 'Enter') {
            e.preventDefault()
            choose(flat[at])
          } else if (e.key === 'Tab') e.preventDefault()
        }}
      />
      <div id="palette-list" class="palette-list" role="listbox" aria-label={t('title')}>
        {shown.map((section) => {
          const options = section.items.map((command) => {
            index += 1
            const i = index
            return (
              // the input owns the keyboard (Enter runs the active option); a click is the pointer's way to run it
              // biome-ignore lint/a11y/useKeyWithClickEvents: see above
              <div
                key={command.id}
                id={option(i)}
                role="option"
                tabIndex={-1}
                aria-selected={i === at}
                class={`palette-option${i === at ? ' active' : ''}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => i !== at && setActive(i)}
                onClick={() => choose(command)}
              >
                <Icon name={command.icon ?? 'folder'} />
                <span class="palette-title">
                  {command.title}
                  {command.current ? <span class="vh">{`, ${t('current')}`}</span> : null}
                </span>
                {command.current ? (
                  <span class="palette-current" aria-hidden="true">
                    ✓
                  </span>
                ) : null}
                {section.heading === null ? <span class="palette-kind">{command.group}</span> : null}
                {command.hint === undefined ? null : <kbd>{command.hint}</kbd>}
              </div>
            )
          })
          return section.heading === null ? (
            <div key={section.id} role="presentation">
              {options}
            </div>
          ) : (
            // biome-ignore lint/a11y/useSemanticElements: a group inside a listbox is a div; a fieldset is not allowed there
            <div key={section.id} role="group" aria-label={section.heading}>
              <div class="palette-heading" aria-hidden="true">
                {section.heading}
              </div>
              {options}
            </div>
          )
        })}
      </div>
      <div class="vh" role="status">
        {query.trim() === '' ? '' : flat.length === 0 ? t('none') : t('count', { count: flat.length })}
      </div>
      {flat.length === 0 ? (
        <p class="palette-none muted" aria-hidden="true">
          {t('none')}
        </p>
      ) : null}
    </Dialog>
  )
}
