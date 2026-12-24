import type { Translation } from 'haraka/i18n'
import type { notice } from './notice.i18n.ts'

const fr: Translation<typeof notice.en> = {
  title: 'Nouveau courriel',
  body: { one: '{count} nouveau message', other: '{count} nouveaux messages' },
}
export default fr
