import { formatDateWith, type Locale } from 'haraka/i18n'
import { buildMail } from '../mail-builder.ts'
import { booking } from './booking.i18n.ts'

export type NoticeKind = 'created' | 'updated' | 'destroyed'

export interface OwnerNoticeInput {
  /** The server's name: the sender's domain. */
  readonly me: string
  readonly to: string
  readonly pageTitle: string
  readonly kind: NoticeKind
  readonly visitor: { readonly name: string; readonly email: string }
  /** Epoch ms of the booking's start, shown in `timeZone`. */
  readonly start: number
  readonly timeZone: string
  readonly note: string
  readonly now: number
  readonly messageId: string
  /** The owner's language; its catalog must be loaded. */
  readonly locale: Locale
}

/** The mail telling a page owner that a visitor booked, moved or cancelled (RFC 3834 `auto-generated`). */
export function ownerNotice(o: OwnerNoticeInput): Uint8Array {
  const { t } = booking.in(o.locale)
  const date = formatDateWith(o.locale, o.start, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: o.timeZone,
  })
  const subject = {
    created: 'notice.subject.created',
    updated: 'notice.subject.updated',
    destroyed: 'notice.subject.destroyed',
  } as const
  const intro = {
    created: 'notice.intro.created',
    updated: 'notice.intro.updated',
    destroyed: 'notice.intro.destroyed',
  } as const
  return buildMail({
    from: { name: o.pageTitle, email: `MAILER-DAEMON@${o.me}` },
    to: o.to,
    subject: t(subject[o.kind], { title: o.pageTitle, name: o.visitor.name }),
    now: o.now,
    messageId: o.messageId,
    auto: 'auto-generated',
    language: o.locale,
    text: [
      t(intro[o.kind], { title: o.pageTitle }),
      '',
      t('notice.who', { visitor: `${o.visitor.name} <${o.visitor.email}>` }),
      t('notice.when', { date, zone: o.timeZone }),
      ...(o.note ? ['', t('notice.note'), o.note] : []),
    ].join('\n'),
  })
}
