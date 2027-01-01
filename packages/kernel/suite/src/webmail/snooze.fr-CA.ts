import type { Translation } from 'haraka/i18n'
import type { snooze } from './snooze.i18n.ts'

const fr: Translation<typeof snooze.en> = {
  'action.snooze': 'Reporter',
  'action.unsnooze': 'Annuler le report',
  'action.snoozeUntil': 'Reporter jusqu’à…',
  'dialog.title': 'Reporter jusqu’à',
  'preset.later': 'Plus tard aujourd’hui',
  'preset.evening': 'Ce soir',
  'preset.tomorrow': 'Demain',
  'preset.weekend': 'Cette fin de semaine',
  'preset.nextWeek': 'La semaine prochaine',
  'pick.label': 'Choisir une date et une heure',
  'pick.input': 'Date et heure du retour',
  'pick.confirm': 'Reporter',
  'problem.past': 'Choisissez une heure au moins une minute dans le futur',
  'problem.far': {
    one: 'Un message peut être reporté de {count} jour au plus',
    other: 'Un message peut être reporté de {count} jours au plus',
  },
  'toast.snoozed': {
    one: '{count} conversation reportée jusqu’à {when}',
    other: '{count} conversations reportées jusqu’à {when}',
  },
  'toast.unsnoozed': {
    one: '{count} conversation remise dans son dossier',
    other: '{count} conversations remises dans leur dossier',
  },
  'row.until': 'Jusqu’à {when}',
  'row.snoozedUntil': 'Reporté jusqu’à {when}',
  'reader.banner': 'Reporté jusqu’à {when}',
  'kw.snooze': 'reporter plus tard rappel rappeler reporté repousser différer',
}

export default fr
