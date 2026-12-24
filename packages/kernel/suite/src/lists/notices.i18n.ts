import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const listNotices = defineNamespace(
  'list-notices',
  {
    'confirm.subject.subscribe': 'Confirm: subscribe {list}',
    'confirm.subject.unsubscribe': 'Confirm: unsubscribe {list}',
    'confirm.ask.subscribe': 'Someone, perhaps you, asked to subscribe {address} to {list}.',
    'confirm.ask.unsubscribe': 'Someone, perhaps you, asked to unsubscribe {address} from {list}.',
    'confirm.how': 'To confirm, reply to this message, or open:',
    'confirm.ignore': 'If you did not ask for this, ignore this message.',
    'help.subject': 'Help for {list}',
    'help.heading': '{title}: {description}',
    'help.label.post': 'Post:',
    'help.label.subscribe': 'Subscribe:',
    'help.label.unsubscribe': 'Unsubscribe:',
    'help.label.owner': 'Owner:',
    'held.subject': 'Post to {list} held for approval',
    'held.intro': 'A post to {list} waits for approval.',
    'held.label.from': 'From:',
    'held.label.subject': 'Subject:',
    'held.label.size': 'Size:',
    'held.size': { one: '{count} byte', other: '{count} bytes' },
    'held.approve': 'To approve it, reply to this message.',
    'held.reject': 'To reject it, send a message to {address}',
    'held.admin': 'Both can also be done in the admin UI.',
    'post.via': '{name} via {list}',
    'post.moderated': 'moderated',
  } as const,
  { dynamicPrefixes: ['confirm.subject.', 'confirm.ask.'] },
)

registerCatalog('list-notices', 'fr-CA', () => import('./notices.fr-CA.ts'))
