---
sourceHash: "b73236892813"
sections:
  "ai-assistants-mcp": "b3412e53d1cc"
  "turn-it-on": "2434fc29d1d8"
  "connect-an-assistant": "6f1b6102df5f"
  "what-an-assistant-may-do": "3cc763fb8fd9"
  "how-much-history-an-assistant-sees": "d74c879572c1"
  "disconnect-an-assistant": "64c4d1bf247e"
  "operators": "e8563190e40a"
  "limits": "dcd3aeaec305"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd3
---

# Assistants d’IA (MCP) {#ai-assistants-mcp}

Haraka a un serveur Model Context Protocol à l’adresse `https://<your mail host>/mcp`. Un assistant d’IA qui parle MCP
(Claude Desktop, Claude Code, VS Code, Cursor et d’autres) peut alors rechercher et lire vos courriels, rédiger des
brouillons, classer des messages, gérer des événements et des contacts, et modifier vos filtres de courriels, en votre
nom. Chaque assistant demande votre accord une seule fois, dans le navigateur, avec votre mot de passe de courriel
habituel (et TOTP ou clé d’accès).

## L’activer {#turn-it-on}

Les installations faites avec quickstart l’activent. Sinon, ajoutez `haraka-suite/mcp` à `config/services` (après
`haraka-suite/auth` et `haraka-suite/jmap`) et écrivez `config/mcp.ini` :

```ini
[main]
enabled=true
; the URL clients use, when the server sits behind a proxy
public_url=https://mail.example.com
```

Le point d’accès exige HTTPS pour les clients distants. Les paramètres OAuth (durée de vie des jetons, enregistrement des
clients) se trouvent dans `config/auth.ini [oauth]`.

## Connecter un assistant {#connect-an-assistant}

Utilisez l’adresse `https://mail.example.com/mcp`. L’assistant ouvre une fenêtre de navigateur : connectez-vous,
décochez tout ce que vous ne voulez pas autoriser, choisissez la quantité de courriels qu’il peut voir (voir plus bas),
puis cliquez sur **Autoriser**.

- **Claude Code** : `claude mcp add --transport http haraka https://mail.example.com/mcp`, puis exécutez `/mcp` dans une
  session et choisissez _Authenticate_.
- **Claude Desktop / claude.ai** : _Settings → Connectors → Add custom connector_, avec l’adresse ci-dessus. Claude se
  connecte depuis les serveurs d’Anthropic, de sorte que l’hôte de courriel doit être joignable depuis Internet.
- **VS Code** : ajoutez à `.vscode/mcp.json` : `{ "servers": { "haraka": { "type": "http", "url": "https://mail.example.com/mcp" } } }`.
- **Cursor** : ajoutez à `~/.cursor/mcp.json` : `{ "mcpServers": { "haraka": { "url": "https://mail.example.com/mcp" } } }`.
- **Tout autre client MCP** : donnez-lui l’adresse; il trouve seul la connexion (découverte OAuth à partir de la
  réponse 401 du serveur, puis enregistrement et connexion dans le navigateur). Le client doit prendre en charge le
  transport Streamable HTTP de MCP et OAuth. Pour un client qui veut un identifiant de client préenregistré, utilisez
  l’enregistrement dynamique à `/oauth/register`.
- **MCP Inspector** (essais) : `npx @modelcontextprotocol/inspector`, transport _Streamable HTTP_. L’Inspector
  s’exécute dans le navigateur à `http://localhost:6274`; autorisez cette origine avec
  `origins=http://localhost:6274` dans `mcp.ini`.

## Ce qu’un assistant peut faire {#what-an-assistant-may-do}

| Droit d’accès                                                                       | Outils                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lire et rechercher vos courriels (`mail:read`)                                      | rechercher, lire un message ou une conversation, lister les dossiers, lister les adresses masquées                                                                                                               |
| Rédiger des brouillons, déplacer, marquer et supprimer des courriels (`mail:write`) | enregistrer des brouillons, déplacer ou archiver, marquer comme lu ou avec drapeau, mettre à la corbeille; créer et modifier des adresses masquées                                                               |
| Envoyer des courriels en votre nom (`mail:send`)                                    | envoyer un brouillon ou un nouveau message                                                                                                                                                                       |
| Calendriers (`calendar:read`, `calendar:write`)                                     | lister les événements, les disponibilités, créer (aussi avec un appel vidéo), modifier et supprimer des événements; lister, créer et modifier des pages de réservation, lister les réservations                  |
| Contacts (`contacts:read`, `contacts:write`)                                        | rechercher, créer et modifier des contacts                                                                                                                                                                       |
| Fichiers (`files:read`, `files:write`)                                              | lister les dossiers, lire les détails d’un fichier et le texte des petits fichiers texte, ajouter un fichier texte, mettre des fichiers à la corbeille; les deux sont désactivés tant que vous ne les cochez pas |
| Filtres de courriels (`filters:write`)                                              | lire et remplacer vos filtres Sieve; les filtres qui transfèrent, répondent automatiquement, notifient ou rejettent exigent aussi `mail:send`                                                                    |

L’envoi est désactivé tant que vous ne le cochez pas. Sans lui, l’assistant ne peut qu’enregistrer des brouillons que
vous relisez et envoyez vous-même. Les clients qui le permettent vous demandent de confirmer les destinataires et
l’objet avant chaque envoi.

Les messages d’autres personnes peuvent contenir du texte écrit pour tromper un assistant. Haraka marque le contenu des
messages, des événements et des contacts comme non fiable dans chaque réponse, et aucun outil ne sert à la fois à lire
le courriel et à l’envoyer. Accordez tout de même seulement ce dont vous avez besoin. Ce que ces valeurs par défaut
empêchent et n’empêchent pas est décrit dans le [modèle de menaces MCP](../../reference/mcp-threat-model.md) (en anglais).

## Période d’historique visible par un assistant {#how-much-history-an-assistant-sees}

La page d’autorisation demande **Quelle période de l’historique peut-elle voir?** : les 7 derniers jours, 30 jours, 90
jours, un an, ou tout. La période de 90 jours est présélectionnée. La fenêtre temporelle se calcule à rebours à partir de chaque
appel et s’applique aussi aux comptes partagés auxquels l’assistant accède.

- La recherche ne renvoie que les courriels reçus dans la fenêtre. Un `after` plus ancien est ramené au début de la
  fenêtre.
- Un message plus ancien que la fenêtre produit la même réponse qu’un message inexistant, que l’assistant le lise, le
  déplace, le marque, le mette à la corbeille, y réponde ou l’envoie. Une conversation n’affiche que ses messages
  compris dans la fenêtre.
- Les listes de dossiers omettent les nombres de messages; une recherche avec `mailbox` et `unread` compte les
  courriels compris dans la fenêtre.
- Les événements de calendrier terminés avant la fenêtre sont masqués. Les événements en cours et à venir, et les
  séries qui ont une occurrence dans la fenêtre, restent. Les disponibilités et les contacts ne sont pas limités.
- Les fichiers ajoutés ou modifiés avant la fenêtre sont masqués : l’assistant ne liste, ne lit et n’écrit que les
  fichiers dont l’heure de création ou de modification est comprise dans la fenêtre. Les dossiers restent visibles par
  leur nom. Un fichier hors de la fenêtre produit la même réponse qu’un fichier inexistant. Un fichier téléversé de nouveau
  compte comme nouveau. Avec une limite, l’assistant peut mettre des fichiers à la corbeille, mais pas des dossiers.
- Les descriptions des outils et les résultats de recherche indiquent la limite, de sorte que l’assistant ne prend pas
  la boîte aux lettres pour une boîte vide.

Le texte cité dans un message compris dans la fenêtre reste visible. Un assistant connecté avant l’existence de ce choix
n’a aucune limite. Les applications connectées affichent « limité aux N derniers jours de courriels ». Pour changer la fenêtre,
reconnectez l’assistant et choisissez de nouveau, ou déconnectez-le d’abord.

## Déconnecter un assistant {#disconnect-an-assistant}

Chaque assistant connecté est listé à `GET /api/v1/me/oauth/grants` (les paramètres de la messagerie Web et de
l’administration affichent la même liste); `DELETE /api/v1/me/oauth/grants/<id>` met fin à son accès immédiatement.
Les personnes qui exploitent le serveur listent et révoquent les autorisations de n’importe quel compte à
`/api/v1/oauth/grants?principal=<id>`. Désactiver un compte met fin à l’accès de tous ses assistants.

## Exploitants {#operators}

L’assistant d’une personne qui exploite le serveur peut aussi faire fonctionner le serveur : statistiques de la file
d’attente, liste, inspection, nouvelle tentative et suppression des courriels en file, santé et compteurs clés, diagnostic
DNS, liste, création et désactivation de comptes, réinitialisation de mots de passe d’application, et résultats de
livraison par identifiant de file d’attente ou de transaction. Avec `/mcp`, cela exige le droit d’accès **Gérer le serveur**
(`admin`), que la page d’autorisation offre seulement aux comptes qui ont le rôle d’exploitant.

Sur l’hôte de courriel lui-même, `haraka-suite mcp` offre les mêmes outils sur stdio à un client local comme Claude
Code. Il s’exécute sous l’utilisateur `haraka`, car seul cet utilisateur lit `/srv/haraka`, et se connecte avec le rôle
d’exploitant. Créez un compte d’exploitant pour l’assistant, avec un mot de passe aléatoire dans un fichier que seul
`haraka` peut lire :

```sh
sudo -u haraka sh -c 'umask 077; head -c 24 /dev/urandom | base64 > /srv/haraka/mcp.password'
sudo -u haraka sh -c '/usr/local/bin/haraka-suite auth -c /srv/haraka user add mcp@example.com --operator --password-stdin < /srv/haraka/mcp.password'
```

Le client lance la commande sans terminal, où sudo ne peut pas vous demander votre mot de passe. Autorisez cette seule
commande sans mot de passe :

```sh
echo "$USER ALL=(haraka) NOPASSWD: /usr/local/bin/haraka-suite mcp -c /srv/haraka --user mcp@example.com --password-file /srv/haraka/mcp.password" | sudo tee /etc/sudoers.d/haraka-mcp
sudo chmod 0440 /etc/sudoers.d/haraka-mcp
sudo visudo -c
```

Ajoutez-la ensuite à Claude Code :

```sh
claude mcp add haraka-ops -- sudo -n -u haraka /usr/local/bin/haraka-suite mcp -c /srv/haraka --user mcp@example.com --password-file /srv/haraka/mcp.password
```

ou à la configuration JSON d’un autre client (Claude Desktop, Cursor, le `.mcp.json` d’un projet) :

```json
{
  "mcpServers": {
    "haraka-ops": {
      "command": "sudo",
      "args": [
        "-n",
        "-u",
        "haraka",
        "/usr/local/bin/haraka-suite",
        "mcp",
        "-c",
        "/srv/haraka",
        "--user",
        "mcp@example.com",
        "--password-file",
        "/srv/haraka/mcp.password"
      ]
    }
  }
}
```

Le mot de passe reste hors de la ligne de commande, où `ps` l’affiche, et hors de l’environnement, que sudo
réinitialise. `-n` fait échouer sudo tout de suite quand la ligne sudoers est absente. Les lignes du journal de
vérification nomment `mcp@example.com`. Exécutée par un utilisateur qui lit l’installation (un essai à partir d’une
copie de travail du dépôt), la commande `haraka-suite mcp` accepte aussi `HARAKA_USER` et `HARAKA_PASSWORD`, ou `HARAKA_TOKEN` (un
jeton de session obtenu avec `POST /auth/token`); sans informations d’identification, le jeton d’administration de http.ini n’atteint que
les routes de la file d’attente, de la santé et d’explication.

## Limites {#limits}

`mcp.ini [limits]` : 60 appels d’outils par minute et par assistant, 50 résultats par liste, corps de message coupés à
20 000 caractères. Chaque appel d’outil est consigné (`mcp call tool=… account=… outcome=…`).
