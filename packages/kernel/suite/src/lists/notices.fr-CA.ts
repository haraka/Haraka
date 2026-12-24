import type { Translation } from 'haraka/i18n'
import type { listNotices } from './notices.i18n.ts'

const fr: Translation<typeof listNotices.en> = {
  'confirm.subject.subscribe': 'Confirmer l’abonnement à la liste {list}',
  'confirm.subject.unsubscribe': 'Confirmer le désabonnement de la liste {list}',
  'confirm.ask.subscribe': 'Quelqu’un, peut-être vous, a demandé d’abonner l’adresse {address} à la liste {list}.',
  'confirm.ask.unsubscribe':
    'Quelqu’un, peut-être vous, a demandé de désabonner l’adresse {address} de la liste {list}.',
  'confirm.how': 'Pour confirmer, répondez à ce message ou ouvrez le lien suivant\u00a0:',
  'confirm.ignore': 'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message.',
  'help.subject': 'Aide pour la liste {list}',
  'help.heading': '{title}\u00a0: {description}',
  'help.label.post': 'Écrire à la liste\u00a0:',
  'help.label.subscribe': 'S’abonner\u00a0:',
  'help.label.unsubscribe': 'Se désabonner\u00a0:',
  'help.label.owner': 'Propriétaire\u00a0:',
  'held.subject': 'Message retenu pour approbation (liste {list})',
  'held.intro': 'Un message destiné à la liste {list} est retenu en attente d’approbation.',
  'held.label.from': 'De\u00a0:',
  'held.label.subject': 'Objet\u00a0:',
  'held.label.size': 'Taille\u00a0:',
  'held.size': { one: '{count} octet', other: '{count} octets' },
  'held.approve': 'Pour l’approuver, répondez à ce message.',
  'held.reject': 'Pour le rejeter, envoyez un message à {address}',
  'held.admin': 'Les deux actions sont aussi possibles dans l’interface d’administration.',
  'post.via': '{name} via {list}',
  'post.moderated': 'modérée',
}
export default fr
