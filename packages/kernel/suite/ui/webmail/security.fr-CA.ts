import type { Translation } from 'haraka/i18n'
import type { security } from './security.i18n.ts'

const fr: Translation<typeof security.en> = {
  'title.verified': 'Domaine de l’expéditeur vérifié',
  'title.partial': 'Domaine de l’expéditeur partiellement vérifié',
  'title.failed': 'Échec de la vérification du domaine de l’expéditeur',
  'title.unknown': 'Aucun résultat enregistré',
  button: 'Vérifications de l’expéditeur\u00a0: {state}',
  source: 'Vérifié par votre serveur à l’arrivée du message.',
  'about.verified': 'Le message a réussi les vérifications qui le relient au domaine de l’adresse de l’expéditeur.',
  'about.partial':
    'Certaines vérifications ont été faites, mais pas assez pour relier le message au domaine de l’adresse de l’expéditeur.',
  'about.failed':
    'Le domaine de l’adresse de l’expéditeur a échoué à sa vérification DMARC\u00a0: le message ne vient peut-être pas de ce domaine.',
  'about.unknown': 'Votre serveur n’a enregistré aucun résultat SPF, DKIM ou DMARC pour ce message.',
  scope:
    'Ces résultats concernent le domaine de l’expéditeur. Ils ne signifient pas que le message est sûr ou digne de confiance.',
  'method.spf': 'SPF',
  'method.dkim': 'DKIM',
  'method.dmarc': 'DMARC',
  'method.tls': 'Connexion',
  'result.pass': 'Réussite',
  'result.fail': 'Échec',
  'result.none': 'Aucun trouvé',
  'result.unknown': 'Aucun résultat enregistré',
  'result.domain': '{result} pour {domain}',
  'tls.tls': 'Livré par une connexion chiffrée entre serveurs (le dernier saut vu par votre serveur).',
  'tls.plain': 'La dernière connexion vue par votre serveur n’était pas chiffrée.',
  details: 'Détails',
  close: 'Fermer',
}

export default fr
