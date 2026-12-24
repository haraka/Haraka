import { buildMail } from '../mail-builder.ts'

export interface OwnerNoticeInput {
  /** The server's name: the sender's domain. */
  readonly me: string
  readonly to: string
  readonly pageTitle: string
  /** What happened, as the opening words of the Subject and the first sentence. */
  readonly verb: string
  readonly visitor: { readonly name: string; readonly email: string }
  readonly when: string
  readonly note: string
  readonly now: number
  readonly messageId: string
  readonly language?: string
}

/** The mail telling a page owner that a visitor booked, moved or cancelled (RFC 3834 `auto-generated`). */
export function ownerNotice(o: OwnerNoticeInput): Uint8Array {
  return buildMail({
    from: { name: o.pageTitle, email: `MAILER-DAEMON@${o.me}` },
    to: o.to,
    subject: `${o.verb}: ${o.pageTitle} with ${o.visitor.name}`,
    now: o.now,
    messageId: o.messageId,
    auto: 'auto-generated',
    ...(o.language && { language: o.language }),
    text: [
      `${o.verb} on your booking page "${o.pageTitle}".`,
      '',
      `Who: ${o.visitor.name} <${o.visitor.email}>`,
      `When: ${o.when}`,
      ...(o.note ? ['', 'Note:', o.note] : []),
    ].join('\n'),
  })
}
