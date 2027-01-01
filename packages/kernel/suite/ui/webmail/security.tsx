import type { JSX } from 'preact'
import { useEffect, useMemo, useRef } from 'preact/hooks'
import { trustedAuthservIds } from '../../src/webmail/cal/invite.ts'
import type { Email } from '../../src/webmail/jmap/types.ts'
import { type Check, type Level, type MethodResult, securityOf } from '../../src/webmail/security.ts'
import { useApp } from './hooks.ts'
import { useT } from './i18n.tsx'
import { Icon } from './icons.tsx'
import { security } from './security.i18n.ts'

const ICON: Record<Level, string> = {
  verified: 'secVerified',
  partial: 'secPartial',
  failed: 'secFailed',
  unknown: 'secUnknown',
}

const TEXT = {
  verified: { title: 'title.verified', about: 'about.verified' },
  partial: { title: 'title.partial', about: 'about.partial' },
  failed: { title: 'title.failed', about: 'about.failed' },
  unknown: { title: 'title.unknown', about: 'about.unknown' },
} as const satisfies Record<Level, { title: keyof typeof security.en; about: keyof typeof security.en }>

const RESULT = {
  pass: 'result.pass',
  fail: 'result.fail',
  none: 'result.none',
  unknown: 'result.unknown',
} as const satisfies Record<Check, keyof typeof security.en>

const TLS = { tls: 'tls.tls', plain: 'tls.plain' } as const

const POPOVER_WIDTH = 352
const GAP = 6

/** Below the button, or above it when that side has more room; kept inside the window. */
function place(pop: HTMLElement, button: HTMLElement): void {
  const r = button.getBoundingClientRect()
  const vw = document.documentElement.clientWidth
  const vh = document.documentElement.clientHeight
  const width = Math.min(POPOVER_WIDTH, vw - 16)
  pop.style.width = `${width}px`
  pop.style.left = `${Math.max(8, Math.min(vw - width - 8, r.left))}px`
  const below = vh - r.bottom
  const fitsBelow = below >= r.top
  pop.style.top = fitsBelow ? `${r.bottom + GAP}px` : 'auto'
  pop.style.bottom = fitsBelow ? 'auto' : `${vh - r.top + GAP}px`
  pop.style.maxHeight = `${Math.max(160, (fitsBelow ? below : r.top) - GAP - 8)}px`
}

const cardId = (email: Email): string => `sec-${email.id}`

function useSecurity(email: Email) {
  const { own } = useApp()
  return useMemo(() => securityOf(email, trustedAuthservIds(own.client)), [email, own])
}

/**
 * The icon by the sender that opens the card of the sender checks this server recorded. The card is the browser's own
 * popover: Enter, Space or a tap opens it.
 */
export function SecurityBadge({ email }: { email: Email }): JSX.Element {
  const t = useT(security)
  const sec = useSecurity(email)
  return (
    <button
      type="button"
      class={`icon-btn sec-btn sec-${sec.level}`}
      popovertarget={cardId(email)}
      aria-haspopup="dialog"
      aria-label={t('button', { state: t(TEXT[sec.level].title) })}
    >
      <Icon name={ICON[sec.level]} />
    </button>
  )
}

/**
 * The card of `SecurityBadge`, a sibling of the row that holds the icon so that its text is not part of that row.
 * Escape, a tap outside or Close closes it and gives the focus back.
 */
export function SecurityCard({ email, onDetails }: { email: Email; onDetails: () => void }): JSX.Element {
  const t = useT(security)
  const sec = useSecurity(email)
  const id = cardId(email)
  const popover = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const pop = popover.current
    const invoker = document.querySelector<HTMLElement>(`button[popovertarget="${CSS.escape(id)}"][aria-haspopup]`)
    if (pop === null || invoker === null) return
    const opening = (e: Event): void => {
      if ((e as ToggleEvent).newState === 'open') place(pop, invoker)
    }
    const opened = (e: Event): void => {
      if ((e as ToggleEvent).newState === 'open') pop.focus({ preventScroll: true })
    }
    pop.addEventListener('beforetoggle', opening)
    pop.addEventListener('toggle', opened)
    return () => {
      pop.removeEventListener('beforetoggle', opening)
      pop.removeEventListener('toggle', opened)
    }
  }, [id])

  const title = t(TEXT[sec.level].title)
  const result = (m: MethodResult): string => {
    const text = t(RESULT[m.result])
    return m.domain === null || m.result === 'unknown' ? text : t('result.domain', { result: text, domain: m.domain })
  }
  const rows: [string, string][] = [
    [t('method.spf'), result(sec.spf)],
    [t('method.dkim'), result(sec.dkim)],
    [t('method.dmarc'), result(sec.dmarc)],
    [t('method.tls'), sec.tls === 'unknown' ? t(RESULT.unknown) : t(TLS[sec.tls])],
  ]
  return (
    <div
      ref={popover}
      id={id}
      popover="auto"
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      class="sec-popover"
      onKeyDown={(e) => {
        // the browser closes the popover on Escape; the app must not also leave the message
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <h3 class={`sec-title sec-${sec.level}`}>
        <Icon name={ICON[sec.level]} /> {title}
      </h3>
      <p>{t(TEXT[sec.level].about)}</p>
      <dl class="sec-rows">
        {rows.map(([name, text]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{text}</dd>
          </div>
        ))}
      </dl>
      <p class="muted">{t('source')}</p>
      <p class="muted">{t('scope')}</p>
      <div class="sec-actions">
        <button
          type="button"
          class="link"
          onClick={() => {
            popover.current?.hidePopover()
            onDetails()
          }}
        >
          {t('details')}
        </button>
        <button type="button" class="link" popovertarget={id} popovertargetaction="hide">
          {t('close')}
        </button>
      </div>
    </div>
  )
}
