import type { Translation } from 'haraka/i18n'
import type { folders } from './folders.i18n.ts'

const fr: Translation<typeof folders.en> = {
  'role.inbox': 'Boîte de réception',
  'role.drafts': 'Brouillons',
  'role.sent': 'Envoyés',
  'role.trash': 'Corbeille',
  'role.junk': 'Pourriels',
  'role.archive': 'Archives',
  'role.snoozed': 'Reportés',
}
export default fr
