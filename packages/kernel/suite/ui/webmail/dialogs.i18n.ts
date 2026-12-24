import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const dialogs = defineNamespace('webmail-dialogs', {
  'shortcuts.title': 'Keyboard shortcuts',
  'move.title': 'Move to folder',
  'move.folder': 'Folder',
  'move.placeholder': 'Folder name',
  'toast.undo': 'Undo',
  'toast.dismiss': 'Dismiss',
  'ask.cancel': 'Cancel',
} as const)

registerCatalog('webmail-dialogs', 'fr-CA', () => import('./dialogs.fr-CA.ts'))
