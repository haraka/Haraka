import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** Snooze: the picker, the menu entries, the toasts and the wake-time lines. */
export const snooze = defineNamespace('webmail-snooze', {
  'action.snooze': 'Snooze',
  'action.unsnooze': 'Unsnooze',
  'action.snoozeUntil': 'Snooze until…',
  'dialog.title': 'Snooze until',
  'preset.later': 'Later today',
  'preset.evening': 'This evening',
  'preset.tomorrow': 'Tomorrow',
  'preset.weekend': 'This weekend',
  'preset.nextWeek': 'Next week',
  'pick.label': 'Pick date and time',
  'pick.input': 'Wake date and time',
  'pick.confirm': 'Snooze',
  'problem.past': 'Pick a time at least a minute from now',
  'problem.far': {
    one: 'Mail can be snoozed for at most {count} day',
    other: 'Mail can be snoozed for at most {count} days',
  },
  'toast.snoozed': {
    one: 'Snoozed {count} conversation until {when}',
    other: 'Snoozed {count} conversations until {when}',
  },
  'toast.unsnoozed': {
    one: 'Moved {count} conversation back',
    other: 'Moved {count} conversations back',
  },
  'row.until': 'Until {when}',
  'row.snoozedUntil': 'Snoozed until {when}',
  'reader.banner': 'Snoozed until {when}',
  'kw.snooze': 'snooze later remind wake postpone defer',
} as const)

registerCatalog('webmail-snooze', 'fr-CA', () => import('./snooze.fr-CA.ts'))
