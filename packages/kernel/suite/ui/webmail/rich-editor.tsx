import DOMPurify from 'dompurify'
import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { htmlToText, linkTarget } from '../../src/webmail/format.ts'
import { compose } from '../../src/webmail/compose.i18n.ts'
import { cleanComposeHtml } from '../../src/webmail/sanitise.ts'
import { type BodyView, readEditable, restoreEditable } from './body-view.ts'
import { askText } from './dialogs.tsx'
import { useT } from './i18n.tsx'

const TOOLS = [
  ['bold', 'rich.bold', 'B'],
  ['italic', 'rich.italic', 'I'],
  ['underline', 'rich.underline', 'U'],
  ['insertUnorderedList', 'rich.bullets', '•'],
  ['insertOrderedList', 'rich.numbers', '1.'],
  ['formatBlock', 'rich.quote', '❝', 'blockquote'],
  ['createLink', 'rich.link', '🔗'],
  ['removeFormat', 'rich.clear', '⌫'],
] as const satisfies readonly (readonly [command: string, label: keyof typeof compose.en, text: string, arg?: string])[]

const STATE_COMMANDS = new Set(['bold', 'italic', 'underline', 'insertUnorderedList', 'insertOrderedList'])

/** Typing reports the field once per pause: sanitising and converting a long quoted thread per key lags. */
const REPORT_MS = 300

/**
 * A contenteditable rich-text field. The DOM is the editing state; changes are sanitised and reported as HTML and
 * its text form, which go out as the text/html and text/plain parts. A pending report is made at once when the field
 * loses focus, before the keys that send or close, and when it unmounts.
 */
export function RichEditor({
  initial,
  onChange,
  restore,
  onView,
  label,
}: {
  initial: string
  onChange: (html: string, text: string) => void
  /** The field's accessible name; default "Message". */
  label?: string
  /** Where the user was when this editor last closed: focus and selection go back there. */
  restore?: BodyView | undefined
  onView?: (view: BodyView) => void
}): JSX.Element {
  const t = useT(compose)
  const ref = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    if (ref.current === null) return
    ref.current.innerHTML = cleanComposeHtml(DOMPurify, initial)
    if (restore !== undefined) restoreEditable(ref.current, restore)
  }, [])
  const remember = (): void => {
    const view = ref.current === null ? null : readEditable(ref.current)
    if (view !== null) onView?.(view)
  }
  const syncActive = (): void => {
    const next = new Set<string>()
    for (const cmd of STATE_COMMANDS) {
      try {
        if (document.queryCommandState(cmd)) next.add(cmd)
      } catch {
        // unsupported command state query
      }
    }
    setActive(next)
  }
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const report = (el: HTMLElement | null = ref.current): void => {
    clearTimeout(pending.current)
    pending.current = undefined
    if (el === null) return
    const html = cleanComposeHtml(DOMPurify, el.innerHTML)
    onChange(html, htmlToText(html))
  }
  const latest = useRef(report)
  latest.current = report
  useEffect(() => {
    const el = ref.current
    return () => {
      if (pending.current !== undefined) latest.current(el)
    }
  }, [])
  const changed = (): void => {
    clearTimeout(pending.current)
    pending.current = setTimeout(() => latest.current(), REPORT_MS)
    syncActive()
  }
  const run = async (command: string, arg?: string): Promise<void> => {
    if (command === 'createLink') {
      // the dialog takes the focus, and the selection with it
      const selection = window.getSelection()
      const kept = selection !== null && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null
      const typed = await askText({
        title: t('rich.link'),
        label: t('rich.link.prompt'),
        confirm: t('rich.link.confirm'),
      })
      const url = typed === null ? null : linkTarget(typed)
      if (url === null) return
      // the page is inert, and the editor cannot take a command, until the closed dialog is out of the DOM
      while (document.querySelector('dialog[open]') !== null) await new Promise((next) => requestAnimationFrame(next))
      ref.current?.focus()
      if (kept !== null) {
        selection?.removeAllRanges()
        selection?.addRange(kept)
      }
      document.execCommand('createLink', false, url)
    } else document.execCommand(command, false, arg)
    ref.current?.focus()
    report()
    syncActive()
  }
  return (
    <div class="rich">
      <div class="rich-tools" role="toolbar" aria-label={t('rich.toolbar')}>
        {TOOLS.map(([command, key, text, arg]) => {
          const label = t(key)
          const isOn = active.has(command)
          return (
            <button
              key={command}
              type="button"
              class={`icon-btn rich-tool${isOn ? ' active' : ''}`}
              aria-pressed={STATE_COMMANDS.has(command) ? isOn : undefined}
              title={label}
              aria-label={label}
              // Keep the selection in the editor.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void run(command, arg)}
            >
              {text}
            </button>
          )
        })}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: a rich-text field needs contenteditable; a textarea holds plain text only */}
      <div
        ref={ref}
        class="rich-body compose-body"
        contentEditable
        role="textbox"
        aria-multiline="true"
        aria-label={label ?? t('field.message')}
        tabIndex={0}
        onInput={() => {
          changed()
          remember()
        }}
        onBlur={() => {
          remember()
          if (pending.current !== undefined) report()
        }}
        onKeyDown={(e) => {
          remember()
          if (pending.current !== undefined && (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey))))
            report()
        }}
        onKeyUp={() => {
          remember()
          syncActive()
        }}
        onMouseUp={() => {
          remember()
          syncActive()
        }}
        onScroll={remember}
      />
    </div>
  )
}
