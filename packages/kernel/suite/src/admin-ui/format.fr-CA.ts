import type { Translation } from 'haraka/i18n'
import type { adminFormat } from './format.i18n.ts'

const fr: Translation<typeof adminFormat.en> = {
  'time.now': 'à l’instant',
  'time.in.minutes': 'dans {count} min',
  'time.in.hours': 'dans {count} h',
  'time.in.days': 'dans {count} j',
  'time.ago.minutes': 'il y a {count} min',
  'time.ago.hours': 'il y a {count} h',
  'time.ago.days': 'il y a {count} j',
  'time.utc': '{date} {time} UTC',
  'size.unlimited': 'illimité',
  'size.b': '{value}\u00a0o',
  'size.kb': '{value}\u00a0Ko',
  'size.mb': '{value}\u00a0Mo',
  'size.gb': '{value}\u00a0Go',
  'size.tb': '{value}\u00a0To',
  'password.short': {
    one: 'Le mot de passe doit compter au moins {count} caractère.',
    other: 'Le mot de passe doit compter au moins {count} caractères.',
  },
  'password.mismatch': 'Les deux mots de passe ne correspondent pas.',
  'quota.storage':
    'Quota de stockage\u00a0: indiquez une taille comme 2\u00a0Go ou 500\u00a0Mo, ou laissez le champ vide pour un quota illimité.',
  'quota.counts': 'Les quotas de messages et de dossiers sont des nombres entiers.',
}
export default fr
