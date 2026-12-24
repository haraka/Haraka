import type { Translation } from 'haraka/i18n'
import type { adminBans } from './bans.i18n.ts'

const fr: Translation<typeof adminBans.en> = {
  'problem.target': 'Saisissez une adresse IPv4 ou IPv6, ou une plage CIDR comme 192.0.2.0/24.',
  'problem.duration': 'Saisissez une durée comme 15 min, 2 h ou 7 j.',
  banned: 'Bannissement de «\u00a0{target}\u00a0» appliqué',
  unbanned: 'Bannissement de «\u00a0{target}\u00a0» levé',
  unlocked: 'Compte «\u00a0{username}\u00a0» déverrouillé',
  intro:
    'Les adresses sont bannies automatiquement après des échecs de connexion répétés (ban.ini). Les bannissements IPv6 couvrent le /64.',
  loading: 'Chargement des bannissements…',
  empty: 'Aucun bannissement actif.',
  'table.label': 'Bannissements actifs',
  'col.target': 'Adresse ou plage',
  'col.until': 'Jusqu’à',
  unban: 'Lever le bannissement',
  'unban.confirm': 'Lever le bannissement de «\u00a0{target}\u00a0»?',
  'ban.title': 'Bannir une adresse',
  'ban.target': 'Adresse ou plage CIDR',
  'ban.targetPlaceholder': '192.0.2.1 ou 2001:db8::/48',
  'ban.duration': 'Durée',
  'ban.submit': 'Bannir',
  'unlock.title': 'Déverrouiller un compte',
  'unlock.intro': 'Un compte est verrouillé après trop d’échecs de connexion (ban.ini, account_threshold).',
  'unlock.username': 'Nom d’utilisateur',
  'unlock.submit': 'Déverrouiller',
}
export default fr
