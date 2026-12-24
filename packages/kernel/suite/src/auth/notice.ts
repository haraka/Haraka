import type { Cancellable, Logger, PrincipalId, Services } from 'haraka/core'
import { formatDateWith, loadCatalogs, type Locale } from 'haraka/i18n'
import { dkimKeyStoreRef } from 'haraka/outbound'
import type { DirectoryBackend } from 'haraka/sasl'
import { languageOfRef } from '../i18n-server.ts'
import { buildMail } from '../mail-builder.ts'
import { queueSystemMail, systemMessageId } from '../system-mail.ts'
import type { PasswordNotice } from './credentials.ts'
import { passwordNotice as texts } from './notice.i18n.ts'

export interface PasswordNoticeInput extends PasswordNotice {
  /** The server's name (config/me). */
  readonly me: string
  readonly to: string
  readonly login: string
  readonly date: Date
  readonly messageId: string
  /** The language of the person's own setting, their domain's or the server's; its catalog must be loaded. */
  readonly locale: Locale
}

/** The mail telling an account its password changed (RFC 3834 `auto-generated`). */
export function passwordNotice(o: PasswordNoticeInput): Uint8Array {
  const { t } = texts.in(o.locale)
  // the server knows no time zone of the person
  const date = formatDateWith(o.locale, o.date, { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })
  return buildMail({
    from: { name: t('from.name', { server: o.me }), email: `MAILER-DAEMON@${o.me}` },
    to: o.to,
    subject: t('subject', { server: o.me }),
    language: o.locale,
    now: o.date.getTime(),
    messageId: o.messageId,
    auto: 'auto-generated',
    text: [
      t('changed', { account: o.login, server: o.me, date }),
      '',
      t('signed-out'),
      t(o.appPasswordsRevoked ? 'app-passwords.revoked' : 'app-passwords.kept'),
      '',
      t('unexpected'),
    ].join('\n'),
  })
}

export interface PasswordNotifierOptions {
  readonly me: string
  readonly services: Services
  readonly directory: DirectoryBackend
  readonly log: Logger
  readonly now: () => number
}

/**
 * `Credentials` `notifyPassword`: mails the principal's first address through the queue, signed with the server's DKIM
 * keys when the `dkim` service runs. A principal without an address gets no mail.
 */
export function passwordNotifier(
  o: PasswordNotifierOptions,
): (principal: PrincipalId, notice: PasswordNotice, signal?: Cancellable) => Promise<void> {
  return async (id, notice, signal) => {
    const principal = await o.directory.principal(id, signal)
    const to = principal?.emails[0] ?? (principal?.name.includes('@') ? principal.name : null)
    if (!principal || !to) return
    const now = o.now()
    const locale = (await o.services.find(languageOfRef)?.forPrincipal(id, signal)) ?? 'en'
    await loadCatalogs(locale, [texts.name])
    const message = passwordNotice({
      ...notice,
      me: o.me,
      to,
      login: principal.name,
      date: new Date(now),
      messageId: systemMessageId('password', o.me, now),
      locale,
    })
    const keys = o.services.find(dkimKeyStoreRef)
    await queueSystemMail({ me: o.me, services: o.services, ...(keys ? { keys } : {}) }, [to], message, signal)
    o.log.info(`password notice queued for principal=${id}`)
  }
}
