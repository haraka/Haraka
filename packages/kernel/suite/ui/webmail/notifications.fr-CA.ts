import type { Translation } from 'haraka/i18n'
import type { notificationsText } from './notifications.i18n.ts'

const fr: Translation<typeof notificationsText.en> = {
  title: 'Notifications',
  'status.on': 'Les notifications sont activées',
  'status.off': 'Les notifications sont désactivées',
  'status.turningOff': 'Désactivation…',
  'status.confirming': 'Confirmation…',
  'status.asking': 'Demande d’autorisation…',
  'status.blocked': 'Les notifications sont bloquées dans ce navigateur',
  'status.waiting': 'En attente de la confirmation du serveur…',
  unavailable: 'Ce serveur n’offre pas Web Push.',
  intro:
    'Recevez une notification à l’arrivée d’un nouveau courriel ou au déclenchement d’un rappel de calendrier, même lorsque la messagerie Web est fermée. Sélectionner la notification ouvre le message ou le jour de l’événement.',
  enable: 'Activer les notifications',
  disable: 'Désactiver les notifications',
  'badge.label': 'Afficher le nombre de messages non lus sur l’icône de l’application',
  'badge.help': 'iPhone exige que les notifications soient autorisées pour l’application.',
  'unsupported.homeScreen':
    'Sur iPhone et iPad, ajoutez cette page à votre écran d’accueil (Partager → Sur l’écran d’accueil), puis ouvrez-la à partir de là pour recevoir des notifications.',
  'unsupported.browser': 'Ce navigateur ne peut pas afficher de notifications poussées.',
}
export default fr
