import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const palette = defineNamespace('webmail-palette', {
  title: 'Command palette',
  input: 'Type a command or search',
  recent: 'Recent',
  none: 'No matching command',
  count: { one: '{count} command', other: '{count} commands' },
  current: 'current',
  'group.go': 'Go to',
  'group.general': 'General',
  'cmd.goTo': 'Go to {place}',
  'cmd.compose': 'Compose a new message',
  'cmd.settings': 'Settings',
  'cmd.settingsPage': 'Settings: {page}',
  'cmd.setting': '{name}: {value}',
  'cmd.shortcuts': 'Show keyboard shortcuts',
  'kw.go': 'open folder mailbox',
  'kw.compose': 'new message write email',
  'kw.search': 'find',
  'kw.settings': 'open preferences options',
  'kw.appearance': 'look colour color mode',
  'kw.composeWindow': 'compose window dock docked full pane floating write',
  'kw.shortcuts': 'keys help hotkeys',
  'kw.signOut': 'logout log off',
} as const)

registerCatalog('webmail-palette', 'fr-CA', () => import('./palette.fr-CA.ts'))
