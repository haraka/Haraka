import type { Translation } from 'haraka/i18n'
import type { mailModel } from './mail-model.i18n.ts'

const fr: Translation<typeof mailModel.en> = {
  'toast.read': { one: '{count} conversation marquée comme lue', other: '{count} conversations marquées comme lues' },
  'toast.unread': {
    one: '{count} conversation marquée comme non lue',
    other: '{count} conversations marquées comme non lues',
  },
  'toast.flagged': { one: 'Drapeau ajouté à {count} conversation', other: 'Drapeau ajouté à {count} conversations' },
  'toast.unflagged': {
    one: 'Drapeau retiré de {count} conversation',
    other: 'Drapeau retiré de {count} conversations',
  },
  'toast.updated': { one: '{count} conversation mise à jour', other: '{count} conversations mises à jour' },
  'toast.labelAdded': {
    one: 'Étiquette « {name} » ajoutée à {count} conversation',
    other: 'Étiquette « {name} » ajoutée à {count} conversations',
  },
  'toast.labelRemoved': {
    one: 'Étiquette « {name} » retirée de {count} conversation',
    other: 'Étiquette « {name} » retirée de {count} conversations',
  },
  'toast.archived': { one: '{count} conversation archivée', other: '{count} conversations archivées' },
  'toast.deleted': {
    one: '{count} conversation mise à la corbeille',
    other: '{count} conversations mises à la corbeille',
  },
  'toast.destroyed': {
    one: '{count} conversation supprimée définitivement',
    other: '{count} conversations supprimées définitivement',
  },
  'toast.spam': {
    one: '{count} conversation signalée comme pourriel',
    other: '{count} conversations signalées comme pourriel',
  },
  'toast.moved': {
    one: '{count} conversation déplacée vers le dossier « {name} »',
    other: '{count} conversations déplacées vers le dossier « {name} »',
  },
  'toast.moved.unnamed': {
    one: '{count} conversation déplacée vers un dossier',
    other: '{count} conversations déplacées vers un dossier',
  },
  'toast.markedFolder': {
    one: '{count} message du dossier « {name} » marqué comme lu',
    other: '{count} messages du dossier « {name} » marqués comme lus',
  },
  'toast.markedFolder.unnamed': {
    one: '{count} message du dossier marqué comme lu',
    other: '{count} messages du dossier marqués comme lus',
  },
  'toast.noUnread': 'Aucun message non lu dans le dossier « {name} »',
  'toast.noUnread.unnamed': 'Aucun message non lu dans le dossier',
  'toast.refused': '{done}; {failed}',
  'toast.notUpdated': 'mise à jour impossible pour {count}',
  'toast.undone': 'Action annulée',
  'toast.noArchive': 'Il n’existe aucun dossier Archives',
  'toast.noJunk': 'Il n’existe aucun dossier Pourriels',
  'toast.gone': 'Ce message n’existe plus',
  'toast.scheduledCanceled': 'Envoi programmé annulé; le message est dans le dossier Brouillons',

  'error.network': 'Impossible de joindre le serveur',
  'error.unauthenticated': 'Votre session est terminée. Connectez-vous de nouveau.',
  'error.forbidden': 'Vous n’avez pas le droit d’effectuer cette action.',
  'error.overQuota': 'Espace de stockage insuffisant. Supprimez des messages ou videz la corbeille.',
  'error.tooLarge': 'Cet élément est trop volumineux pour ce serveur.',
  'error.rateLimit': 'Trop de requêtes. Réessayez dans un instant.',
  'error.notFound': 'Cet élément n’existe plus.',
  'error.serverUnavailable': 'Le serveur est occupé. Réessayez dans un instant.',
  'error.accountReadOnly': 'Ce compte est en lecture seule.',
  'error.cannotUnsend': 'Le message est déjà envoyé',
  'error.folderNotEmpty': 'Le dossier n’est pas vide',
  'error.makeFolder': 'Impossible de créer le dossier « {name} » : {reason}',
  'error.unmapped': 'Une erreur est survenue ({detail})',

  'search.unmatched': 'parenthèse fermante sans correspondance',
  'search.missingClose': 'parenthèse fermante manquante',
  'search.tooDeep': 'imbrication trop profonde',
  'search.noFolder': 'aucun dossier « {name} »',
  'search.noLabel': 'aucune étiquette « {name} »',
  'search.unreadable': 'impossible de lire {term}',
}
export default fr
