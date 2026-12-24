import type { Translation } from 'haraka/i18n'
import type { adminBlocklists } from './blocklists.i18n.ts'

const fr: Translation<typeof adminBlocklists.en> = {
  'banner.label': 'État des listes de blocage',
  'banner.head': {
    one: 'Une adresse d’envoi de ce serveur figure sur une liste de blocage DNS\u00a0: les serveurs de réception qui l’utilisent rejettent le courriel ou le classent comme pourriel.',
    other:
      '{count} adresses d’envoi de ce serveur figurent sur une liste de blocage DNS\u00a0: les serveurs de réception qui l’utilisent rejettent le courriel ou le classent comme pourriel.',
  },
  'banner.see': 'Voir les listes de blocage',
  'banner.item': '{address} sur {list}',
  'banner.removal': 'Demander le retrait',
  'banner.more': '{count} de plus sur la page Domaines',
  'status.muted': 'En sourdine jusqu’au {time}',
  'status.listed': 'Inscrite',
  'status.unknown': 'Vérification impossible',
  'row.clean': { one: 'absente de {count} autre liste', other: 'absente de {count} autres listes' },
  'row.since': 'depuis le {time}',
  'row.latest': 'Dernière vérification\u00a0: {reason}',
  'row.unmute': 'Réactiver',
  'row.mute.label': 'Mettre en sourdine {address} sur {list} pendant',
  'row.mute.choose': 'Mettre en sourdine pendant…',
  'mute.1': '1 jour',
  'mute.7': '1 semaine',
  'mute.30': '30 jours',
  'card.title': 'Listes de blocage',
  'card.intro':
    'Les adresses d’envoi de ce serveur (onboard.ini {ipv4} et {ipv6}, ainsi que les sources de sortie des groupes d’adresses de sortie) sont vérifiées chaque jour sur des listes de blocage DNS. Les exploitants reçoivent un courriel lorsqu’une adresse est inscrite ou retirée.',
  'card.loading': 'Chargement des listes de blocage…',
  'card.off': 'Les vérifications sont désactivées\u00a0: onboard.ini [dnsbl] enabled = false',
  'card.last': 'Dernière vérification\u00a0: {time}',
  'card.notChecked': 'Pas encore vérifié',
  'card.checking': 'Vérification…',
  'card.check': 'Vérifier maintenant',
  'card.none':
    'Aucune adresse d’envoi publique n’est configurée, donc aucune n’est vérifiée. Indiquez les adresses publiques de ce serveur dans onboard.ini, aux clés {ipv4} et {ipv6} (ce qu’écrit {quickstart}), ou définissez la clé {address} d’une source de sortie dans shaping.yaml.',
  'card.skipped': 'Non vérifiées\u00a0: {items}.',
  'card.skipped.item': '{value} ({reason})',
  'skip.range': 'une plage\u00a0: seules les adresses individuelles sont vérifiées',
  'skip.notAddress': 'n’est pas une adresse',
  'skip.notPublic': 'n’est pas une adresse publique',
  'card.more': {
    one: '{count} autre adresse configurée n’est pas vérifiée\u00a0: au plus 32 adresses sont vérifiées.',
    other: '{count} autres adresses configurées ne sont pas vérifiées\u00a0: au plus 32 adresses sont vérifiées.',
  },
  'table.label': 'Inscriptions aux listes de blocage',
  'col.address': 'Adresse',
  'col.list': 'Liste',
  'col.status': 'État',
  'col.answer': 'Réponse',
  'col.actions': 'Actions',
  'clean.line': '{address}\u00a0: {status}',
  'clean.unchecked': 'pas encore vérifiée',
  'clean.count': { one: 'absente de {count} liste', other: 'absente de {count} listes' },
  spamhaus:
    'Spamhaus refuse les requêtes qui passent par un résolveur public (Google, Cloudflare, Quad9 et autres) ou qui dépassent son volume gratuit; ces réponses s’affichent comme «\u00a0vérification impossible\u00a0», jamais comme une inscription. Utilisez votre propre résolveur, ou une clé Spamhaus DQS gratuite dans onboard.ini, à la clé {dqs}.',
  'notify.checked': 'Adresses d’envoi vérifiées',
  'notify.muted': 'Notifications en sourdine pour {address} sur {list}',
  'notify.unmuted': 'Notifications réactivées pour {address} sur {list}',
}
export default fr
