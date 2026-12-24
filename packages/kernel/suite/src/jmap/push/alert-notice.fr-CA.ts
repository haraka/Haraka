import type { Translation } from 'haraka/i18n'
import type { alertText } from './alert-notice.i18n.ts'

const fr: Translation<typeof alertText.en> = {
  'title.none': '(Sans titre)',
  'allday.today': 'Aujourd’hui, toute la journée',
  'allday.tomorrow': 'Demain, toute la journée',
  'allday.in': { one: 'Dans {count} jour, toute la journée', other: 'Dans {count} jours, toute la journée' },
  'when.now': 'Commence maintenant',
  'when.ahead': 'Commence dans {span}',
  'when.behind': 'A commencé il y a {span}',
  'span.pair': '{major} et {minor}',
  body: '{when} ({time})',
}
export default fr
