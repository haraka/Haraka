import type { Cancellable, Logger, PrincipalId, Services } from 'haraka/core'
import { dkimKeyStoreRef } from 'haraka/outbound'
import type { DirectoryBackend } from 'haraka/sasl'
import { queueSystemMail, systemMessageId } from '../system-mail.ts'
import type { PasswordNotice } from './credentials.ts'

export interface PasswordNoticeInput extends PasswordNotice {
  /** The server's name (config/me). */
  readonly me: string
  readonly to: string
  readonly login: string
  readonly date: Date
  readonly messageId: string
}

/** The mail telling an account its password changed (RFC 3834 `auto-generated`). */
export function passwordNotice(o: PasswordNoticeInput): Uint8Array {
  const lines = [
    `From: Haraka on ${o.me} <MAILER-DAEMON@${o.me}>`,
    `To: ${o.to}`,
    `Subject: [${o.me}] Your password was changed`,
    `Date: ${o.date.toUTCString()}`,
    `Message-ID: ${o.messageId}`,
    'Auto-Submitted: auto-generated',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    `The password of ${o.login} on ${o.me} was changed on ${o.date.toUTCString()}.`,
    '',
    'Web sessions and mail apps signed in with the old password were signed out. Passkeys still sign in.',
    `App passwords were ${o.appPasswordsRevoked ? 'revoked' : 'kept'}.`,
    '',
    'If you did not expect this, tell your administrator at once.',
  ]
  return Buffer.from(`${lines.join('\r\n')}\r\n`)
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
    const message = passwordNotice({
      ...notice,
      me: o.me,
      to,
      login: principal.name,
      date: new Date(now),
      messageId: systemMessageId('password', o.me, now),
    })
    const keys = o.services.find(dkimKeyStoreRef)
    await queueSystemMail({ me: o.me, services: o.services, ...(keys ? { keys } : {}) }, [to], message, signal)
    o.log.info(`password notice queued for principal=${id}`)
  }
}
