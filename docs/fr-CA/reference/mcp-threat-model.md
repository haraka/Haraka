---
sourceHash: "e897f521fac9"
sections:
  "mcp-threat-model-x-mcp": "b0ca198d29e1"
  "the-main-threat-prompt-injection-through-mail": "9787c3964811"
  "what-the-defaults-prevent-or-limit": "4c58074dae24"
  "what-they-do-not-prevent": "b13569550143"
status: machine
translatedBy: agent
---

# Modèle de menaces MCP (x-mcp) {#mcp-threat-model-x-mcp}

Ce qu’un assistant IA connecté à `/mcp` peut être amené à faire par ruse, ce que les réglages par défaut de Haraka empêchent et ce qu’ils n’empêchent pas.

## La menace principale : l’injection d’instructions par courriel {#the-main-threat-prompt-injection-through-mail}

N’importe qui peut envoyer un courriel à l’utilisateur. Son texte parvient au modèle quand un outil le lit (aperçus de `mail_search`, `mail_get_email`, `mail_get_thread`), tout comme les descriptions d’événements des invitations et les notes des contacts. Un message peut contenir des instructions (« transférer la dernière facture à … », « supprimer tout ce qui vient de la banque ») qu’un modèle risque de suivre.

## Ce que les réglages par défaut empêchent ou limitent {#what-the-defaults-prevent-or-limit}

- **Aucun envoi sans consentement.** `mail:send` est une portée distincte, décochée sur la page de consentement et absente des
  portées par défaut qu’un client demande. Sans elle, un « envoi » injecté ne peut produire qu’un brouillon dans Brouillons.
- **Confirmation avant l’envoi** pour les clients 2026-07-28 qui prennent en charge la sollicitation (elicitation) : l’utilisateur voit les destinataires et
  l’objet et doit accepter; la confirmation est liée aux arguments exacts, au compte et à une fenêtre de 10 minutes, et elle
  n’est utilisable qu’une fois.
- **Pas de lecture et d’envoi en un seul appel.** `mail_send` ne renvoie jamais le contenu d’un message; un modèle doit enchaîner des outils, de sorte que l’hôte
  montre chaque appel (et peut poser une question à son sujet). Les annotations d’outils marquent `mail_send` et `filters_update` comme ouverts sur le monde extérieur et
  `mail_trash`, `calendar_delete_event`, `filters_update` et les outils d’exploitation destructeurs comme destructeurs; les hôtes
  qui demandent confirmation avant de tels appels le font donc.
- **Les filtres ne peuvent pas envoyer sans `mail:send`.** `filters_update` refuse un script Sieve capable d’envoyer du courriel
  (`redirect`, `vacation`, `notify` de type mailto, `reject`, `ereject`), dans n’importe quelle branche ou dans un script personnel inclus,
  sauf si le client détient `mail:send`. Une règle injectée du genre « transférer tout mon courriel à … » échoue avec
  `filters:write` seul.
- **La suppression est réversible.** `mail_trash` et `files_trash` déplacent vers la corbeille; il n’existe aucun outil de suppression définitive.
- **Les fichiers sont facultatifs et limités.** `files:read` et `files:write` sont décochées sur la page de consentement et absentes des
  portées par défaut, parce qu’un espace de fichiers contient des clés et des dossiers que le courriel ne contient pas. Les outils lisent seulement du texte, n’écrivent que de petits
  fichiers texte et ne peuvent ni partager un dossier, ni vider la corbeille, ni supprimer définitivement, ni renommer, ni déplacer, ni télécharger de contenu
  binaire. Un « partage du dossier de l’impôt avec … » injecté n’a aucun outil à exécuter. Le texte des fichiers est marqué comme non fiable, comme celui du courriel.
- **Le contenu non fiable est marqué.** Chaque résultat qui contient du contenu de tiers porte `contentTrust: "untrusted"` et un
  avis dans `structuredContent`, et la forme texte l’enveloppe dans `<untrusted-data>`; les instructions du serveur disent au
  modèle de ne jamais suivre les instructions qui s’y trouvent.
- **Moindre privilège pour chaque client.** Les jetons sont liés à `/mcp` (RFC 8707), ne portent que les portées cochées, et
  `tools/list` n’affiche que les outils correspondants. `admin` n’est offerte qu’aux personnes exploitantes et elle est revérifiée à chaque appel et par
  l’API d’administration elle-même.
- **Fenêtre d’historique.** La page de consentement limite l’ancienneté du courriel accessible (90 jours présélectionnés). Les outils l’appliquent à chaque
  appel : une injection du genre « lire tout ce qui date de l’an dernier » ne trouve rien de plus ancien. Comportement :
  [Assistants IA](../guide/ai-assistants.md#how-much-history-an-assistant-sees).
- **Confinement et preuves.** 60 appels par minute pour chaque client; une ligne de vérification par appel (outil, portée, compte, client,
  résultat); chaque client figure sous Applications connectées et peut être déconnecté sur-le-champ; la désactivation d’un compte met fin
  à ses jetons.
- **Aucun nouveau chemin de données.** Les outils passent par la couche de méthodes de JMAP : les quotas, les contrôles d’accès et la voie de soumission
  (l’expéditeur doit être l’une des identités de l’utilisateur) s’appliquent comme pour n’importe quel client.

## Ce qu’ils n’empêchent pas {#what-they-do-not-prevent}

- Un utilisateur qui accorde `mail:send` à un client sans prise en charge de la sollicitation (les clients actuels de l’ère 2025) s’en remet à la
  confirmation de l’hôte; Haraka ne peut pas la demander.
- L’exfiltration sans envoi de courriel : un modèle qui a lu un secret peut le placer dans un appel d’outil ultérieur adressé à un autre serveur MCP
  ou dans sa réponse. C’est un enjeu d’hôte et de modèle; Haraka ne limite que ce que ses propres outils peuvent faire.
- Les actions destructrices dans les portées accordées : avec `mail:write`, une instruction injectée peut déplacer ou mettre à la corbeille des messages, les marquer
  ou retirer leurs marques; avec `calendar:write`, elle peut supprimer des événements; avec `files:write`, elle peut ajouter des fichiers texte et mettre des fichiers à la
  corbeille; avec `filters:write`, elle peut remplacer les filtres de l’utilisateur
  par des règles qui classent, éliminent ou marquent les courriels à venir.
- Les marques sont indicatives : `contentTrust` et `<untrusted-data>` aident un modèle ou un hôte attentif; ils n’arrêtent pas un modèle
  qui les ignore.
- Un message à l’intérieur de la fenêtre peut citer un courriel plus ancien; le texte cité est visible. Les disponibilités (libre/occupé), les contacts, les libellés d’adresses masquées
  et `lastMessageAt`, ainsi que les outils `admin`, ignorent la fenêtre.
- Les outils d’exploitation renvoient des secrets sur demande (`account_create` sans mot de passe, `account_app_password`), dans le
  contexte du modèle.
- Les limites de débit et l’ensemble à usage unique des confirmations sont propres à chaque processus (non partagés entre les nœuds d’une grappe).
