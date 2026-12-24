import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const notice = defineNamespace('test.worker-notice', {
  title: 'New mail',
  body: { one: '{count} new message', other: '{count} new messages' },
} as const)

registerCatalog('test.worker-notice', 'fr-CA', () => import('./notice.fr-CA.ts'))
