import type { Translation } from 'haraka/i18n'
import type { dmarcNotice } from './notice.i18n.ts'

const fr: Translation<typeof dmarcNotice.en> = {
  'from.name': 'Haraka sur {server}',
  subject: '[{server}] Alertes DMARC pour {domain}',
  intro: 'Les rapports DMARC de {domain} demandent votre attention\u00a0:',
  'failing-source': {
    one: '{ip}\u00a0: {count} message des {days} derniers jours a échoué à l’alignement DMARC, et cette adresse n’a jamais réussi.',
    other:
      '{ip}\u00a0: {count} messages des {days} derniers jours ont échoué à l’alignement DMARC, et cette adresse n’a jamais réussi.',
  },
  'failing-share': '{share}\u00a0% des {messages} messages des {days} derniers jours ont échoué à l’alignement DMARC.',
  'policy-change': 'La politique DMARC de {domain} est passée de {previous} à {current}.',
  enforcement: {
    one: '{count} message des {days} derniers jours a été mis en quarantaine ou rejeté en raison de la politique DMARC.',
    other:
      '{count} messages des {days} derniers jours ont été mis en quarantaine ou rejetés en raison de la politique DMARC.',
  },
  'unreadable-report': {
    one: '{count} rapport des {days} derniers jours n’a pas pu être lu ({reason}).',
    other: '{count} rapports des {days} derniers jours n’ont pas pu être lus ({reason}).',
  },
  'reports-stopped': {
    one: 'Aucun rapport DMARC n’est arrivé depuis {count} jour, alors que des rapports arrivaient régulièrement auparavant.',
    other:
      'Aucun rapport DMARC n’est arrivé depuis {count} jours, alors que des rapports arrivaient régulièrement auparavant.',
  },
  link: 'Détails et accusé de réception des alertes\u00a0: {link}',
}
export default fr
