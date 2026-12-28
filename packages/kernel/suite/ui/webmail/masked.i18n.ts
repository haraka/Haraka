import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const masked = defineNamespace('webmail-masked', {
  title: 'Masked addresses',
  unsupported: 'This server does not offer masked addresses.',
  empty: 'No masked addresses yet.',
  'new.label': 'New masked address',
  'new.description': 'Label',
  'new.description.hint': 'What it is for',
  'new.site': 'Site',
  'new.create': 'Create',
  'state.pending': 'Pending',
  'state.enabled': 'Enabled',
  'state.disabled': 'Disabled: mail goes to Trash',
  'state.deleted': 'Deleted: mail is refused',
  'row.copy': 'Copy',
  'row.copyLabel': 'Copy {address}',
  'row.disableLabel': 'Disable {address}',
  'row.enableLabel': 'Enable {address}',
  'row.deleteLabel': 'Delete {address}',
  'row.createdLast': 'Created {created} · last message {last}',
  'row.createdNone': 'Created {created} · no mail yet',
  'row.disable': 'Disable',
  'row.enable': 'Enable',
  'row.delete': 'Delete',
  'row.deleteTitle': 'Delete {address}?',
  'row.deleteMessage': 'Mail to it will be refused.',
} as const)

registerCatalog('webmail-masked', 'fr-CA', () => import('./masked.fr-CA.ts'))
