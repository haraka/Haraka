import type { Translation } from 'haraka/i18n'
import type { booking } from './booking.i18n.ts'

const fr: Translation<typeof booking.en> = {
  'shell.title': 'Réserver une plage horaire',
  'shell.loading': 'Chargement…',
  'page.notFound.title': 'Introuvable',
  'page.notFound': 'Cette page de réservation n’existe pas.',
  'video.title': 'Appel vidéo',
  'video.host.named': 'Cette réunion ne peut être animée que par {name}.',
  'video.host.owner': 'Cette réunion ne peut être animée que par la personne qui en est propriétaire.',
  'video.notOpen': 'L’appel vidéo de cette réunion n’est pas encore ouvert.',
  'video.ended': 'L’appel vidéo de cette réunion est terminé.',
  'video.unavailable': 'Impossible de démarrer l’appel vidéo. Réessayez plus tard.',
  'event.booked': 'Réservation faite par {visitor}',
  'event.note': 'Note\u00a0: {note}',
  'event.video': 'Appel vidéo\u00a0: {url}',
  'event.cancel': 'Annuler ou modifier la réservation\u00a0: {link}',
  'ics.summary': '{title} avec {name}',
  'notice.subject.created': 'Nouvelle réservation\u00a0: {title} avec {name}',
  'notice.subject.updated': 'Réservation déplacée\u00a0: {title} avec {name}',
  'notice.subject.destroyed': 'Réservation annulée\u00a0: {title} avec {name}',
  'notice.intro.created': 'Nouvelle réservation sur votre page de réservation «\u00a0{title}\u00a0».',
  'notice.intro.updated': 'Réservation déplacée sur votre page de réservation «\u00a0{title}\u00a0».',
  'notice.intro.destroyed': 'Réservation annulée sur votre page de réservation «\u00a0{title}\u00a0».',
  'notice.who': 'Qui\u00a0: {visitor}',
  'notice.when': 'Quand\u00a0: {date} ({zone})',
  'notice.note': 'Note\u00a0:',
}
export default fr
