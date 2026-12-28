import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const notificationsText = defineNamespace('webmail-notifications', {
  title: 'Notifications',
  'status.on': 'Notifications are on',
  'status.off': 'Notifications are off',
  'status.turningOff': 'Turning off…',
  'status.confirming': 'Confirming…',
  'status.asking': 'Asking…',
  'status.blocked': 'Notifications are blocked in this browser',
  'status.waiting': 'Waiting for the server to confirm…',
  unavailable: 'This server does not offer Web Push.',
  intro:
    "Get a notification when new mail arrives or a calendar alert goes off, even when the webmail is closed. Selecting it opens the message or the event's day.",
  enable: 'Turn on notifications',
  disable: 'Turn off notifications',
  'badge.label': 'Show unread count on the app icon',
  'badge.help': 'iPhone needs notifications allowed for the app.',
  'unsupported.homeScreen':
    'On iPhone and iPad, add this page to your Home Screen (Share → Add to Home Screen) and open it from there to get notifications.',
  'unsupported.browser': 'This browser cannot show push notifications.',
} as const)

registerCatalog('webmail-notifications', 'fr-CA', () => import('./notifications.fr-CA.ts'))
