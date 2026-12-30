import type { Locale } from 'haraka/i18n'
import { buildMail } from '../mail-builder.ts'
import type { AlertDetail, DomainAlert } from './alert-store.ts'
import { dmarcNotice as texts } from './notice.i18n.ts'

export interface DmarcNoticeInput {
  /** The server's name (config/me). */
  readonly me: string
  readonly to: readonly string[]
  readonly domain: string
  readonly alerts: readonly DomainAlert[]
  /** The admin page of the domain; null: none to name. */
  readonly link: string | null
  readonly date: Date
  readonly messageId: string
  /** The domain's language; its catalog must be loaded. */
  readonly locale: Locale
}

const policyText = (p: AlertDetail | string | number | null | undefined): string => {
  const t = (typeof p === 'object' && p !== null ? p : {}) as Record<string, string | number>
  return `p=${t.p} sp=${t.sp} adkim=${t.adkim} aspf=${t.aspf} pct=${t.pct}`
}

/** The mail that lists a domain's open DMARC alerts (RFC 3834 `auto-generated`). */
export function dmarcNotice(o: DmarcNoticeInput): Uint8Array {
  const { t } = texts.in(o.locale)
  const line = (a: DomainAlert): string => {
    const d = a.detail as Record<string, string | number | AlertDetail | null>
    const days = Number(d.days)
    switch (a.kind) {
      case 'failing-source':
        return t('failing-source', { ip: String(d.ip), count: Number(d.messages), days })
      case 'failing-share':
        return t('failing-share', { share: Number(d.share), messages: Number(d.messages), days })
      case 'policy-change':
        return t('policy-change', {
          domain: String(d.domain),
          previous: policyText(d.previous),
          current: policyText(d.new),
        })
      case 'enforcement':
        return t('enforcement', { count: Number(d.messages), days })
      case 'unreadable-report':
        return t('unreadable-report', { count: Number(d.failures), days, reason: String(d.reason) })
      case 'reports-stopped':
        return t('reports-stopped', { count: days })
    }
  }
  return buildMail({
    from: { name: t('from.name', { server: o.me }), email: `MAILER-DAEMON@${o.me}` },
    to: o.to,
    subject: t('subject', { server: o.me, domain: o.domain }),
    language: o.locale,
    now: o.date.getTime(),
    messageId: o.messageId,
    auto: 'auto-generated',
    text: [
      t('intro', { domain: o.domain }),
      '',
      ...o.alerts.map((a) => `- ${line(a)}`),
      ...(o.link ? ['', t('link', { link: o.link })] : []),
    ].join('\n'),
  })
}
