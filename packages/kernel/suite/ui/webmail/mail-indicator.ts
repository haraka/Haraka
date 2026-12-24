import { shell } from './shell.i18n.ts'
import { countLabel } from './tab-badge.ts'

/** The Inbox's unread conversations on the Mail entry of the app switcher; in Mail the sidebar shows them. */
export function mailIndicator(unread: number, inMail: boolean): { text: string; label: string } | null {
  if (inMail || unread <= 0) return null
  return { text: countLabel(unread), label: shell.t('unread.count', { count: unread }) }
}
