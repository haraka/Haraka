import { defineNamespace, registerCatalog } from 'haraka/i18n'

/** What a booking page's server writes for a visitor or its owner: the pages, the event text, the notice mail. */
export const booking = defineNamespace('booking', {
  'shell.title': 'Book a time',
  'shell.loading': 'Loading…',
  'page.notFound.title': 'Not found',
  'page.notFound': 'This booking page does not exist.',
  'video.title': 'Video call',
  'video.host.named': 'Only {name} can host this meeting.',
  'video.host.owner': 'Only its owner can host this meeting.',
  'video.notOpen': "This meeting's video call is not open yet.",
  'video.ended': "This meeting's video call has ended.",
  'video.unavailable': 'The video call could not be started. Try again later.',
  'event.booked': 'Booked by {visitor}',
  'event.note': 'Note: {note}',
  'event.video': 'Video call: {url}',
  'event.cancel': 'Cancel or reschedule: {link}',
  'ics.summary': '{title} with {name}',
  'notice.subject.created': 'New booking: {title} with {name}',
  'notice.subject.updated': 'Booking moved: {title} with {name}',
  'notice.subject.destroyed': 'Booking cancelled: {title} with {name}',
  'notice.intro.created': 'New booking on your booking page "{title}".',
  'notice.intro.updated': 'Booking moved on your booking page "{title}".',
  'notice.intro.destroyed': 'Booking cancelled on your booking page "{title}".',
  'notice.who': 'Who: {visitor}',
  'notice.when': 'When: {date} ({zone})',
  'notice.note': 'Note:',
} as const)

registerCatalog('booking', 'fr-CA', () => import('./booking.fr-CA.ts'))
