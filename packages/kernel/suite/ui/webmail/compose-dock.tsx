import type { JSX } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { compose } from '../../src/webmail/compose.i18n.ts'
import type { ComposeWindow, ComposeWindows, WindowMode } from '../../src/webmail/state/compose-windows.ts'
import type { PendingSends } from '../../src/webmail/state/pending-sends.ts'
import type { DockProps } from './compose.tsx'
import { useStore } from './hooks.ts'
import { useT } from './i18n.tsx'

/**
 * The docked and folded compose windows, fixed at the bottom right. The app gets the top of the layer as `--dock-top`,
 * which lifts the upload tray and the calendar alerts clear of it.
 */
export function ComposeDock({
  windows,
  pending,
  pane,
}: {
  windows: ComposeWindows
  pending: PendingSends
  pane: (w: ComposeWindow, dock: DockProps) => JSX.Element
}): JSX.Element {
  const t = useT(compose)
  const { items, focused, request } = useStore(windows.store, (s) => s)
  const docked = items.filter((w) => w.mode !== 'full')
  const layer = useRef<HTMLDivElement>(null)

  const [said, setSaid] = useState('')
  const seen = useRef(new Map<number, WindowMode>())
  useEffect(() => {
    let message = ''
    for (const w of docked) {
      const before = seen.current.get(w.id)
      const title = w.c.state.draft.subject || t('pane.title.new')
      if (before === 'docked' && w.mode === 'minimized') message = t('dock.minimized', { title })
      if (before === 'minimized' && w.mode === 'docked') message = t('dock.restored', { title })
    }
    seen.current = new Map(items.map((w) => [w.id, w.mode]))
    if (message !== '') setSaid(message)
  })

  const empty = docked.length === 0
  useEffect(() => {
    const el = layer.current
    const app = el?.closest<HTMLElement>('.app')
    if (el === null || el === undefined || app === null || app === undefined) return
    const measure = (): void => {
      const top = empty ? 0 : window.innerHeight - el.getBoundingClientRect().top
      app.style.setProperty('--dock-top', `${Math.max(0, Math.round(top))}px`)
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    // the pending sends lift the layer by their own height
    const stop = pending.store.subscribe(() => requestAnimationFrame(measure))
    addEventListener('resize', measure)
    return () => {
      watch.disconnect()
      stop()
      removeEventListener('resize', measure)
      app.style.removeProperty('--dock-top')
    }
  }, [empty, pending])

  return (
    <div class="compose-layer" ref={layer} {...(empty ? {} : { role: 'group', 'aria-label': t('dock.label') })}>
      {docked.map((w) =>
        pane(w, {
          minimized: w.mode === 'minimized',
          focused: focused === w.id,
          request,
          onMinimize: () => windows.minimize(w.id),
          onRestore: () => windows.focus(w.id),
          onExpand: () => windows.expand(w.id),
        }),
      )}
      <p class="vh dock-announce" aria-live="polite" aria-atomic="true">
        {said}
      </p>
    </div>
  )
}
