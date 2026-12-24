import { defineNamespace, registerCatalog } from 'haraka/i18n'

export const uploadText = defineNamespace('webmail-uploads', {
  'state.queued': 'Waiting',
  'state.uploading': 'Uploading',
  'state.committing': 'Adding',
  'state.done': 'Added',
  'state.conflict': 'Name taken',
  'state.error': 'Failed',
  'state.refused': 'Not uploaded',
  'state.canceled': 'Canceled',
  'summary.waiting': { one: '{count} file needs your answer', other: '{count} files need your answer' },
  'summary.progress': 'Uploading {current} of {total} · {percent}',
  'summary.failed': { one: '{count} could not be uploaded', other: '{count} could not be uploaded' },
  'summary.done': { one: 'Uploaded {count} file', other: 'Uploaded {count} files' },
  'tray.label': 'Uploads',
  'tray.close': 'Close the upload list',
  'tray.retry': 'Retry',
  'tray.cancel': 'Cancel {name}',
  'tray.dismiss': 'Dismiss {name}',
  'conflict.title': 'A file named “{name}” already exists',
  'conflict.new': 'New: {size} · {date}',
  'conflict.legend': 'What to do',
  'conflict.keepBoth': 'Keep both',
  'conflict.replace': 'Replace',
  'conflict.toTrash': 'The old file goes to the Trash.',
  'conflict.deleted': 'The old file is deleted for good.',
  'conflict.skip': 'Skip',
  'conflict.all': { one: 'Do this for the next {count} conflict', other: 'Do this for the next {count} conflicts' },
  'conflict.cancelAll': 'Cancel all',
  'conflict.continue': 'Continue',
  'error.busy': 'The server is busy. Try again.',
  'error.skipped': 'Skipped',
  'error.tooBig':
    '“{name}” is {size}. This server accepts files up to {max} in the browser. Larger files can be added with WebDAV.',
  'error.refused': '“{name}”: {reason}',
} as const)

registerCatalog('webmail-uploads', 'fr-CA', () => import('./uploads.fr-CA.ts'))
