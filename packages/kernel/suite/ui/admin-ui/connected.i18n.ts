import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const adminConnected = defineNamespace('admin-connected', {
  title: 'Connected apps',
  intro: 'AI assistants and other apps you allowed to use your mail through MCP.',
  empty: 'No connected apps.',
  'col.app': 'App',
  'col.access': 'Access',
  'col.connected': 'Connected',
  'col.lastUsed': 'Last used',
  'col.actions': 'Actions',
  history: { one: 'limited to the last {count} day', other: 'limited to the last {count} days' },
  disconnect: 'Disconnect',
  'disconnect.confirm': 'Disconnect {client}? It loses access at once.',
  disconnected: 'Disconnected {client}',
} as const)

registerCatalog('admin-connected', 'fr-CA', () => import('./connected.fr-CA.ts'))
