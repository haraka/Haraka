import type { Translation } from 'haraka/i18n'
import type { profileNames } from './mobileconfig.i18n.ts'

const fr: Translation<typeof profileNames.en> = {
  calendars: '{name} (calendriers)',
  contacts: '{name} (contacts)',
}
export default fr
