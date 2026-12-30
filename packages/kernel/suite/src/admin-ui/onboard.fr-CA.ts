import type { Translation } from 'haraka/i18n'
import type { onboard } from './onboard.i18n.ts'

const SET = 'Définissez {type} {name} {value}'
const ONLY_MOVING = '(seulement si vous déplacez ici les courriels du domaine)'

const fr: Translation<typeof onboard.en> = {
  'check.lookup-failed':
    'Recherche de {lookup} impossible ({resolver})\u00a0: {reason}. Ce n’est pas un verdict sur l’enregistrement.',
  'check.resolver.system': 'résolveur de ce serveur',
  'check.resolver.authority': 'serveurs de noms de la zone {zone}',
  'check.reason.timeout': 'aucune réponse à temps',
  'check.reason.servfail': 'réponse SERVFAIL',
  'check.reason.refused': 'requête refusée',
  'check.reason.aborted': 'vérification annulée',
  'check.reason.other': '{detail}',
  'check.https-waiting':
    '{url} n’est pas encore joignable\u00a0: le résolveur de ce serveur ne voit pas l’enregistrement DNS de son hôte, donc la connexion est impossible. La prochaine vérification réessaiera.',
  'check.tlsa-unsupported': 'Impossible de vérifier ici l’enregistrement TLSA\u00a0: {detail}',
  'check.ptr.missing':
    '{ip} n’a pas de DNS inverse (PTR)\u00a0: Gmail, Outlook et la plupart des serveurs de réception rejettent les courriels d’une adresse qui n’en a pas, ou les classent comme pourriels. Demandez à votre fournisseur d’hébergement (celui qui vous a fourni {ip}) de définir son PTR sur {mx}.',
  'check.ptr.other-name':
    '{ip} renvoie vers {names}, et non vers {mx}, le nom que ce serveur annonce avec EHLO\u00a0: les serveurs de réception s’attendent à ce que les deux concordent. Demandez à votre fournisseur d’hébergement (celui qui vous a fourni {ip}) de définir son PTR sur {mx}.',
  'check.ptr.other-name-aws':
    '{ip} renvoie vers {names}, et non vers {mx}, le nom que ce serveur annonce avec EHLO\u00a0: les serveurs de réception s’attendent à ce que les deux concordent. Demandez à votre fournisseur d’hébergement (celui qui vous a fourni {ip}) de définir son PTR sur {mx}. Chez AWS, définissez-le sur l’adresse IP élastique\u00a0: {command} (l’enregistrement A du nom {mx} doit d’abord pointer vers {ip}).',
  'check.ptr.no-forward':
    '{name} ne se résout pas vers {ip}\u00a0: les serveurs de réception vérifient que le DNS inverse et le DNS direct concordent. Définissez {type} {name} {ip}.',
  'check.https-unreachable': '{url} est inaccessible en HTTPS avec un certificat vérifié',
  'check.policy.status': '{url} a répondu {status}',
  'check.policy.too-large': '{url} sert une politique de plus de 64\u00a0Ko',
  'check.policy.different': '{url} sert une politique différente',
  'check.well-known.not-redirect': '{url} a répondu {status}; il doit rediriger vers {expected}',
  'check.well-known.wrong-target': '{url} redirige vers {target}; destination attendue\u00a0: {expected}',
  'check.port25.blocked':
    'Le port 25 sortant semble bloqué\u00a0: ce serveur n’a pas pu se connecter à un serveur de courriel public. Les courriels destinés à d’autres domaines restent en file d’attente tant que le port n’est pas ouvert. La plupart des services infonuagiques le bloquent pour les nouveaux comptes (AWS\u00a0: demandez la levée de la limite d’envoi de courriels; Google Cloud ne l’ouvre jamais)\u00a0: adressez-vous à votre fournisseur d’hébergement.',
  'check.pending': {
    one: 'Enregistrement publié sur les serveurs de noms de la zone {zone}. Les caches DNS peuvent conserver l’ancienne réponse jusqu’à {count} minute, de sorte que certains serveurs de réception ne le voient pas encore.',
    other:
      'Enregistrement publié sur les serveurs de noms de la zone {zone}. Les caches DNS peuvent conserver l’ancienne réponse jusqu’à {count} minutes, de sorte que certains serveurs de réception ne le voient pas encore.',
  },
  'check.pending-aged': {
    one: 'Enregistrement publié sur les serveurs de noms de la zone {zone} il y a {age}\u00a0min. Aucun résolveur indépendant ne le voit encore; les caches DNS peuvent conserver l’ancienne réponse encore {count} minute au plus.',
    other:
      'Enregistrement publié sur les serveurs de noms de la zone {zone} il y a {age}\u00a0min. Aucun résolveur indépendant ne le voit encore; les caches DNS peuvent conserver l’ancienne réponse encore {count} minutes au plus.',
  },
  'check.stale':
    'Les serveurs de noms de la zone {zone} ont cet enregistrement, mais aucun résolveur ne le voit {age}\u00a0min après la publication, soit plus que la durée de conservation de l’ancienne réponse permise par la zone ({count}\u00a0min). Vérifiez que les enregistrements NS du domaine chez son bureau d’enregistrement désignent ces serveurs.',
  'check.missing.mx': `Aucun enregistrement MX\u00a0: les courriels destinés à {name} ne peuvent pas atteindre ce serveur. ${SET}`,
  'check.missing.spf': `Aucun enregistrement SPF\u00a0: les courriels envoyés depuis ce serveur échoueront à la vérification SPF. ${SET}`,
  'check.missing.dkim': `Aucun enregistrement de clé DKIM\u00a0: les serveurs de réception ne peuvent pas vérifier les signatures de ce serveur, donc DKIM et DMARC échouent. ${SET}`,
  'check.missing.dmarc': `Aucun enregistrement DMARC\u00a0: les serveurs de réception n’appliquent aucune politique aux courriels falsifiés au nom du domaine et n’envoient aucun rapport. ${SET}`,
  'check.missing.address': `Aucun enregistrement {type} pour {name}\u00a0: les clients ne peuvent pas se connecter et le certificat pour {name} ne peut pas être émis. ${SET}`,
  'check.missing.other': `Aucun enregistrement {type} {name}\u00a0: {purpose}. ${SET}`,
  'check.wrong.address': `{name} se résout vers {found}, et non vers {value}\u00a0: les clients ne peuvent pas se connecter et le certificat pour {name} ne peut pas être émis. ${SET}`,
  'check.wrong.generic': `{name} contient {found}. ${SET}`,
  'check.wrong.path': `Le chemin de contexte diffère. ${SET}`,
  'check.wrong.spf-duplicate': `{count} enregistrements SPF à {name}\u00a0: les serveurs de réception y voient une erreur permanente, donc SPF échoue pour tous les courriels (RFC 7208 §3.2). Fusionnez-les en un seul. ${SET}`,
  'check.wrong.duplicate': `{count} enregistrements {kind} à {name}\u00a0: les serveurs de réception y voient une erreur; n’en gardez qu’un. ${SET}`,
  'check.wrong.dkim-key': `La clé DKIM publiée est une autre clé. ${SET}`,
  'check.wrong.dkim-type': `Le type de clé publié diffère. ${SET}`,
  'check.wrong.dmarc-policy': `Enregistrement DMARC sans p= valide. ${SET}`,
  'check.wrong.mta-sts-id': `L’identifiant MTA-STS est périmé, donc les expéditeurs conservent l’ancienne politique. ${SET}`,
  'check.wrong.no-rua': `Aucune adresse de rapport rua=. ${SET}`,
  'check.wrong.spf-all': `SPF autorise tous les hôtes (+all)\u00a0: n’importe qui peut envoyer au nom du domaine {name}. ${SET}`,
  'check.wrong.mx-null': `{name} publie un MX nul\u00a0: il n’accepte aucun courriel. ${SET} ${ONLY_MOVING}.`,
  'check.wrong.mx-elsewhere': `Les courriels destinés à {name} vont à {found}, et non à ce serveur. ${SET} ${ONLY_MOVING}.`,
  'check.wrong.spf-missing':
    'SPF n’inclut pas {absent}\u00a0: les courriels envoyés depuis ce serveur échoueront à la vérification SPF. Définissez\u00a0: {merged}',
  'check.warn.spf-indirect':
    'SPF ne liste pas directement {absent}, seulement par include ou redirect\u00a0: assurez-vous qu’ils couvrent ce serveur, ou définissez\u00a0: {merged}',
  'check.warn.tlsa-unsigned': 'Publié, mais la réponse n’a pas été validée par DNSSEC; DANE exige DNSSEC',
  'check.warn.dmarc-none': 'p=none ne fait que surveiller; passez à quarantine quand les rapports sont propres',
  'check.wrong.spf-lookups':
    'SPF exige plus de {max} recherches DNS ({count}); les serveurs de réception s’arrêtent à {max} et SPF échoue avec une erreur permanente (RFC 7208 §4.6.4). Remplacez les termes «\u00a0include\u00a0» par des plages «\u00a0ip4\u00a0» ou «\u00a0ip6\u00a0», ou retirez les expéditeurs que le domaine n’utilise plus.',
  'check.wrong.apex-cname':
    '{domain} est un CNAME vers {target}\u00a0: un CNAME masque tous les autres enregistrements de son nom, donc MX, SPF et DMARC ne peuvent pas fonctionner. Supprimez-le; pour un site Web au domaine, utilisez l’ALIAS ou l’aplatissement de CNAME de votre hébergeur DNS.',
  'check.wrong.dmarc-dkim-reject':
    'DMARC p=reject est publié, mais la clé DKIM {selector} ne passe pas encore la vérification\u00a0: les serveurs de réception rejetteront les courriels qui échouent à l’alignement SPF, comme les courriels transférés. Publiez d’abord la clé DKIM, ou définissez p=none jusqu’à ce qu’elle passe la vérification.',
  'check.wrong.dmarc-dkim-quarantine':
    'DMARC p=quarantine est publié, mais la clé DKIM {selector} ne passe pas encore la vérification\u00a0: les serveurs de réception classeront comme pourriels les courriels qui échouent à l’alignement SPF, comme les courriels transférés. Publiez d’abord la clé DKIM, ou définissez p=none jusqu’à ce qu’elle passe la vérification.',
  'purpose.mx': 'Achemine vers ce serveur les courriels du domaine',
  'purpose.address': 'Adresse de l’hôte {host}',
  'purpose.address-ipv6': 'Adresse IPv6 de l’hôte {host}',
  'purpose.spf': 'SPF\u00a0: quels hôtes peuvent envoyer au nom du domaine',
  'purpose.dkim.active': 'Clé publique DKIM de la clé de signature',
  'purpose.dkim.pending': 'Clé publique DKIM de la prochaine clé (rotation)',
  'purpose.dkim.retired':
    'Clé publique DKIM d’une clé retirée\u00a0: les courriels signés avec elle sont encore vérifiés; conservez-la jusqu’au {until}',
  'purpose.dkim.retired-unneeded': 'Clé publique DKIM d’une clé retirée\u00a0: elle n’est plus nécessaire',
  'purpose.dmarc':
    'DMARC\u00a0: ce que font les serveurs de réception des courriels qui échouent à l’alignement SPF et DKIM',
  'purpose.mta-sts': 'MTA-STS\u00a0: les expéditeurs doivent utiliser TLS vérifié vers les hôtes MX',
  'purpose.mta-sts-host': 'Sert la politique MTA-STS en HTTPS (le certificat doit nommer cet hôte)',
  'purpose.tls-rpt': 'TLS-RPT\u00a0: où les expéditeurs signalent les échecs TLS',
  'purpose.srv.submissions': 'Clients de courriel\u00a0: soumission sur TLS',
  'purpose.srv.submission': 'Clients de courriel\u00a0: soumission avec STARTTLS',
  'purpose.srv.imaps': 'Clients de courriel\u00a0: IMAP sur TLS',
  'purpose.srv.imap': 'Clients de courriel\u00a0: IMAP avec STARTTLS',
  'purpose.srv.imap-none': 'Clients de courriel\u00a0: aucun IMAP en clair',
  'purpose.srv.pop3s': 'Clients de courriel\u00a0: POP3 sur TLS',
  'purpose.srv.pop3': 'Clients de courriel\u00a0: POP3 avec STARTTLS',
  'purpose.srv.pop3-none': 'Clients de courriel\u00a0: aucun POP3 en clair',
  'purpose.srv.jmap': 'Clients JMAP (RFC 8620 §2.2)',
  'purpose.dav.caldav': 'Clients de calendrier (CalDAV), RFC 6764',
  'purpose.dav.carddav': 'Clients de contacts (CardDAV), RFC 6764',
  'purpose.dav.caldav-path': 'Clients de calendrier (CalDAV)\u00a0: le chemin de contexte',
  'purpose.dav.carddav-path': 'Clients de contacts (CardDAV)\u00a0: le chemin de contexte',
  'purpose.dav.caldav-none': 'Clients de calendrier (CalDAV)\u00a0: aucun CalDAV en clair',
  'purpose.dav.carddav-none': 'Clients de contacts (CardDAV)\u00a0: aucun CardDAV en clair',
  'purpose.autoconfig': 'Configuration automatique de Thunderbird',
  'purpose.autodiscover': 'Outlook Autodiscover',
  'purpose.tlsa': 'DANE\u00a0: la clé du certificat MX (exige DNSSEC; à mettre à jour avant que la clé change)',
  'plan.manual': '{name} est hors de la zone {zone}\u00a0: publiez-le là où la zone de ce nom est hébergée.',
  'plan.replaces-owned': 'Remplace ce que ce serveur avait publié\u00a0: {found}.',
  'plan.cname-conflict':
    '{name} contient {found}; un CNAME ne partage son nom avec aucun autre enregistrement, donc publier {type} {value} supprime ce contenu.',
  'plan.proxied':
    'Cloudflare agit comme mandataire pour {name} (nuage orange)\u00a0: les serveurs et les clients de courriel joignent Cloudflare, et non ce serveur. La publication passe l’enregistrement en «\u00a0DNS uniquement\u00a0».',
  'plan.unchanged': 'Déjà publié',
  'plan.spf-updates': 'Remplace l’enregistrement SPF publié par ce serveur ({current}) par {value}.',
  'plan.spf-covered': 'L’enregistrement SPF inclut déjà ce serveur',
  'plan.nothing-new': 'rien de nouveau',
  'plan.conflict.mx-null':
    '{name} publie un MX nul\u00a0: il n’accepte aucun courriel. Remplacer le MX envoie à ce serveur tous les courriels destinés à {name}\u00a0: ne le faites que si vous déplacez ici les courriels du domaine.',
  'plan.conflict.mx':
    'Les courriels destinés à {name} vont maintenant à {exchanges}. Remplacer le MX envoie à ce serveur tous les courriels destinés à {name}\u00a0: ne le faites que si vous déplacez ici les courriels du domaine.',
  'plan.conflict.spf': {
    one: 'L’enregistrement SPF {found} est déjà publié; un domaine ne peut en avoir qu’un. La fusion conserve {kept} et ajoute {added}.',
    other:
      'Les enregistrements SPF {found} sont déjà publiés; un domaine ne peut en avoir qu’un. La fusion conserve {kept} et ajoute {added}.',
  },
  'plan.conflict.dmarc': 'Un enregistrement DMARC existe ({found}). Le remplacer publie la politique de ce serveur.',
  'plan.conflict.other': '{name} contient {type} {found}. Le remplacer publie la valeur de ce serveur.',
  'dnsbl.meaning.spamhaus-sbl': 'SBL\u00a0: une source de pourriels ou une activité de pollupostage',
  'dnsbl.meaning.spamhaus-css':
    'SBL CSS\u00a0: une source de pourriels «\u00a0snowshoe\u00a0» (répartis sur de nombreuses adresses)',
  'dnsbl.meaning.spamhaus-xbl': 'XBL\u00a0: un hôte exploité (maliciel, réseau de zombies, mandataire ouvert)',
  'dnsbl.meaning.spamhaus-drop': 'DROP\u00a0: un réseau détourné ou criminel',
  'dnsbl.meaning.spamhaus-pbl':
    'PBL\u00a0: une plage d’adresses d’accès grand public qui ne devrait pas envoyer de courriels directement',
  'dnsbl.meaning.mailspike-l5': 'L5\u00a0: la pire réputation',
  'dnsbl.meaning.mailspike-l4': 'L4\u00a0: une très mauvaise réputation',
  'dnsbl.meaning.mailspike-l3': 'L3\u00a0: une mauvaise réputation',
  'dnsbl.meaning.virusfree-botnet': 'un membre d’un réseau de zombies',
  'dnsbl.meaning.spamcop': 'des courriels de cette adresse ont été signalés comme pourriels à SpamCop',
  'dnsbl.meaning.senderscore': 'Validity RPBL\u00a0: une mauvaise réputation d’envoi',
  'dnsbl.unchecked.empty': 'une réponse vide',
  'dnsbl.unchecked.refused-misspelt': 'la liste a refusé la requête\u00a0: le nom de la zone est mal orthographié',
  'dnsbl.unchecked.refused-open-resolver':
    'la liste a refusé la requête\u00a0: elle est passée par un résolveur public ou ouvert (utilisez votre propre résolveur ou une clé Spamhaus DQS)',
  'dnsbl.unchecked.refused-too-many':
    'la liste a refusé la requête\u00a0: trop de requêtes (utilisez une clé Spamhaus DQS ou votre propre résolveur)',
  'dnsbl.unchecked.refused': 'la liste a refusé la requête ({answer})',
  'dnsbl.unchecked.unexpected': 'une réponse inattendue\u00a0: {answers}',
  'dnsbl.unchecked.timeout': 'aucune réponse dans le délai imparti',
  'dnsbl.unchecked.servfail': 'les serveurs de noms de la liste ont échoué (SERVFAIL)',
  'dnsbl.unchecked.resolver-refused': 'le résolveur a refusé la requête',
  'dnsbl.unchecked.failed': 'la recherche a échoué\u00a0: {detail}',
}
export default fr
