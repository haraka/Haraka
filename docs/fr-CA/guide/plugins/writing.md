---
sourceHash: "8f66241dfd95"
sections:
  "writing-a-plugin": "4301f912654a"
  "set-up-a-project": "d2fc448a0f0a"
  "the-native-plugin": "19eb7a707edc"
  "what-to-import": "574e6088e3ac"
  "notes": "8a390db63291"
  "test-it": "fa5fd71bdbef"
  "install-it": "7d3ae9e7db4d"
  "config-files": "950f8f21ddc8"
  "redis": "e7557dbd47e8"
  "a-service-plugin-video-calls-for-bookings": "15982bea7fd5"
  "extension-points": "ab63f3353ee6"
  "backing-up-what-a-plugin-stores": "cb7f959c4409"
  "the-same-plugin-v3-style": "373cd10a5eb9"
status: reviewed
translatedBy: agent
reviewedBy: agent-rd4
---

# Écrire un module d’extension {#writing-a-plugin}

Créez un module d’extension Haraka v4 avec un fichier de configuration et des tests, d’abord comme module TypeScript
natif, puis dans le style v3.

L’exemple, `subject_filter`, examine l’objet de chaque message après DATA. Quand l’objet contient un mot de la liste, les
destinataires qui ont demandé un filtrage strict ne reçoivent pas le message; tous les autres le reçoivent quand même.

## Préparer un projet {#set-up-a-project}

Node 24.22 ou une version plus récente. Travaillez dans un dossier où `haraka` est installé, afin que le module
d’extension et ses tests puissent l’importer :

```sh
mkdir mail-plugins && cd mail-plugins
npm init -y
npm pkg set type=module
npm i haraka
npx haraka -p subject_filter
```

`haraka -p` écrit `plugins/subject_filter.ts`, `test/subject_filter.test.ts` et un README pour le module d’extension.
`--check` écrit plutôt un module d’extension `defineCheck`, `--legacy` un module de style v3. Node exécute directement les
fichiers `.ts`, sans étape de compilation.

## Le module d’extension natif {#the-native-plugin}

Remplacez `plugins/subject_filter.ts` :

```ts
import { definePlugin } from "haraka";

export default definePlugin({
  name: "subject_filter",
  config: {
    file: "subject_filter.ini",
    schema: {
      main: {
        words: "list=",
        strict: "list<email>=",
      },
    },
  },
  hooks: {
    data_post(ctx) {
      const subject = (ctx.headers.decoded("Subject")[0] ?? "").toLowerCase();
      const word = ctx.config.main.words.find((w) =>
        subject.includes(w.toLowerCase()),
      );
      if (word === undefined) return;
      ctx.results.add({ fail: word });
      const strict = new Set(
        ctx.config.main.strict.map((a) => a.toLowerCase()),
      );
      for (let i = ctx.txn.rcpts.length - 1; i >= 0; i--) {
        if (strict.has(ctx.txn.rcpts[i]?.address.address.toLowerCase() ?? ""))
          ctx.txn.envelope.removeRecipient(i);
      }
    },
  },
});
```

- `config` nomme le fichier et son schéma. Le serveur valide le fichier selon le schéma; `ctx.config.main.words` est donc un
  tableau de chaînes. Un fichier invalide empêche le démarrage; une modification invalide par la suite conserve la
  dernière bonne configuration. Chaque clé peut aussi provenir de l’environnement (`HARAKA_SUBJECT_FILTER__MAIN__WORDS`).
  Le langage des schémas est décrit dans le [README de @haraka/config](https://github.com/haraka/haraka-config#schema-api);
  tout Standard Schema (zod, valibot) fonctionne aussi. Plus de fichiers et des valeurs par défaut livrées : [Fichiers de configuration](#config-files).
- Un crochet ne renvoie rien pour laisser le message poursuivre son chemin, ou renvoie une décision : [`reject(550, '5.7.1', 'text')`](../../../reference/generated/objects.md#reject) (en anglais),
  [`tempfail()`](../../../reference/generated/objects.md#tempfail) (en anglais), [`discard()`](../../../reference/generated/objects.md#discard) (en anglais), tous exportés par `haraka`. Une exception ou un dépassement de délai devient un `451` : le
  serveur expéditeur réessaie.
- [`ctx.results.add`](../../../reference/generated/objects.md#pluginresults) (en anglais) consigne ce que le module d’extension a trouvé, pour les journaux et pour les modules d’extension
  suivants.
- `envelope.removeRecipient(i)` retire un destinataire de la livraison et laisse les autres; le journal des modifications le
  consigne.

Pour réécrire l’enveloppe (`setMailFrom`, `addRecipient`, `replaceRecipient`), construisez la nouvelle adresse avec
`parseAddress('user@example.com')` ou `buildAddress(localPart, domain)`, tous deux exportés par `haraka`. Ces fonctions la
valident comme la session valide MAIL FROM et RCPT TO, et lèvent une erreur devant une adresse invalide; `''` et `<>`
désignent l’expéditeur nul. Comme `[main] postel` de smtp.ini, elles acceptent une partie locale de plus de 64 octets (SRS,
VERP), sauf si `{ postel: false }` est passé. Une partie locale qui n’est pas un dot-atom est passée entre guillemets :
`buildAddress('"a b"', 'example.com')`.

`v3HeadersDecoded(ctx.headers)` renvoie la table `transaction.header.headers_decoded` de Haraka 3, pour un module
d’extension qui la transmet : les valeurs conservent leurs espaces de fin et reçoivent à la suite les paramètres RFC 2231
décodés, ce que `headers.decoded()` ne fait pas.

Chaque crochet SMTP, ses arguments et les décisions qu’il accepte : [la table des crochets](../../../../packages/kernel/haraka/src/smtp/hooks.ts).

Ce qu’un module d’extension rédige pour une personne (corps du message d’un courriel, page) passe par un catalogue de messages :
[Localiser un module d’extension](localizing.md).

`config/subject_filter.ini` :

```ini
[main]
words = lottery, prize
strict = ann@example.com
```

## Quoi importer {#what-to-import}

Importez depuis `haraka` et nulle part ailleurs :

```ts
import { definePlugin, reject, tempfail, type OutboundHooks } from "haraka";
```

La racine contient ce qu’un module d’extension utilise : les définitions, les décisions, les contextes, les notes et
les schémas de configuration, les types de crochets (entrants et sortants), les références de service, les éléments SASL
d’un module d’ouverture de session, les fonctions de localisation et `publicFetch`.

Tout autre sous-chemin du paquet (`haraka/core`, `haraka/queue`, `haraka/redis`, …) est interne. haraka-suite et les
modules complémentaires les utilisent, et ils peuvent changer dans n’importe quelle version.
[La liste](../../../../packages/kernel/haraka/README.md#internal-subpaths) (en anglais) se trouve dans le README du paquet.
`haraka/redis` est un client brut : un module d’extension qui l’importe doit épingler la version de `haraka`.
Un module qui a besoin de Redis importe plutôt `redisServiceRef` depuis `haraka` : voir [Redis](#redis).

## Les notes {#notes}

Les notes transmettent une valeur d’un module d’extension au suivant. [`ctx.session.notes`](../../../reference/generated/objects.md#notes) (en anglais) dure autant que la connexion,
`ctx.txn.notes` autant que la transaction, et un module d’extension v3 voit les mêmes valeurs dans `connection.notes` et
`transaction.notes`. Une clé typée est la méthode recommandée :

```ts
import { defineNote } from "haraka";

const score = defineNote<number>("score", "session", () => 0);

ctx.session.notes.set(score, ctx.session.notes.ensure(score) + 1);
const now = ctx.session.notes.get(score); // number | undefined
```

Une clé a la portée `"session"` ou `"transaction"`; l’employer sur l’autre portée lève une erreur. Un nom fonctionne
aussi, comme en v3, et partage le même stockage que les clés typées. Lue par son nom, une note est de type `unknown` :

```ts
ctx.session.notes.seen_greeting = true;
const seen = ctx.session.notes.seen_greeting === true;
delete ctx.session.notes.seen_greeting;
```

`notes.get("a.b")` et `notes.set("a.b", value)` prennent un chemin à points, créent les objets en chemin et lisent
`undefined` devant un chemin absent, comme `haraka-notes`. `get`, `set`, `ensure`, `delete` et `legacy` forment l’API :
les affecter ou les supprimer comme nom de note lève une erreur (les notes v3 ne peuvent pas les contenir non plus).
Une note de transaction qui n’est pas du JSON (un `Map`, une fonction, un cycle) est abandonnée quand le message est
mis en file d’attente; les clés typées n’acceptent que des valeurs JSON.

## Le tester {#test-it}

Remplacez `test/subject_filter.test.ts`. Le test exécute le vrai serveur SMTP dans le même processus, avec la configuration
sous forme d’objets (nommés d’après le fichier, sans l’extension), et un deuxième module d’extension qui prend chaque
message à la place de la file d’attente :

```ts
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createServer, definePlugin, type Server } from "haraka";
import subjectFilter from "../plugins/subject_filter.ts";

/** Takes every message instead of the queue and records who it would reach. */
const reached: string[][] = [];
const capture = definePlugin({
  name: "capture",
  hooks: {
    queue(ctx) {
      reached.push(ctx.txn.rcpts.map((r) => r.address.address));
      return { id: "test" };
    },
  },
});

describe("subject_filter", () => {
  let server: Server;
  before(async () => {
    server = await createServer({
      config: {
        smtp: {
          main: { host_list: ["example.com"] },
          "listener:mx": { host: "127.0.0.1", port: 0, tls: "none" },
        },
        http: { main: { enabled: false } },
        log: { main: { level: "emerg" } },
        subject_filter: {
          main: { words: "lottery,prize", strict: "ann@example.com" },
        },
        plugins: ["subject_filter", "capture"],
      },
      plugins: [subjectFilter, capture],
    });
  });
  after(() => server.close());

  async function send(subject: string): Promise<string> {
    const conn = server.inject("mx");
    let reply = Buffer.from(await conn.read()).toString();
    const lines = [
      "EHLO client.test",
      "MAIL FROM:<x@sender.test>",
      "RCPT TO:<ann@example.com>",
      "RCPT TO:<bob@example.com>",
      "DATA",
    ];
    for (const line of [...lines, `Subject: ${subject}\r\n\r\nHello\r\n.`]) {
      conn.write(`${line}\r\n`);
      reply = Buffer.from(await conn.read()).toString();
    }
    await conn.end();
    return reply;
  }

  it("delivers a clean message to everyone", async () => {
    reached.length = 0;
    assert.match(await send("Minutes"), /^250 /);
    assert.deepEqual(reached, [["ann@example.com", "bob@example.com"]]);
  });

  it("drops a matching message for strict recipients only", async () => {
    reached.length = 0;
    assert.match(await send("You won the LOTTERY"), /^250 /);
    assert.deepEqual(reached, [["bob@example.com"]]);
  });
});
```

```sh
node --test
```

Pour essayer un fichier de message avec le module d’extension et la configuration de `config/` :

```sh
npx haraka -t subject_filter --message msg.eml --envrcpt ann@example.com,bob@example.com
```

La commande affiche chaque réponse SMTP, les crochets exécutés et les résultats (`txn.subject_filter: {"fail":["lottery"]}`).
`@haraka/testing` offre `createTestKernel` pour des tests au niveau des crochets, sans serveur :
[son README](../../../../packages/kernel/testing/README.md) (en anglais).

## L’installer {#install-it}

Copiez `plugins/subject_filter.ts` dans le dossier `plugins/` du serveur et `config/subject_filter.ini` dans son dossier
`config/`, ajoutez `subject_filter` à `config/plugins` et redémarrez. Un module d’extension placé là importe `haraka` depuis
le serveur en cours d’exécution, même avec une installation globale. Un module d’extension publié sur npm sous le nom
`haraka-plugin-<name>` est livré en JavaScript compilé : Node ne retire pas les types sous `node_modules`.

## Fichiers de configuration {#config-files}

La clé `config` d’un module d’extension nomme son fichier principal. Le module peut aussi lire d’autres fichiers et livrer sa
propre configuration par défaut. L’exemple, `dnsbl_lite`, refuse les clients dont l’adresse commence par un préfixe de la
liste (`dnsbl_lite.zones`), donne la raison à partir d’une table (`[routes]`), réécrit des alias (`dnsbl_lite.aliases.json`)
et limite les destinataires par domaine (une section par domaine).

`plugins/dnsbl_lite/index.ts` :

```ts
import { definePlugin, parseAddress, reject, tempfail } from 'haraka'

export default definePlugin({
  name: 'dnsbl_lite',
  config: {
    file: 'dnsbl_lite.ini',
    schema: {
      main: { text: 'string=Listed', max: 'int=3' },
      routes: 'map<string>',
      '*': { max: 'int=3' },
    },
    files: {
      zones: { file: 'dnsbl_lite.zones', format: 'list' },
      aliases: { file: 'dnsbl_lite.aliases.json', format: 'json', schema: { aliases: 'map<email>' } },
    },
    defaults: new URL('./config/', import.meta.url),
  },
  hooks: {
    connect(ctx) {
      const { zones } = ctx.config.files
      const zone = zones.find((prefix) => ctx.session.remote.ip.startsWith(prefix))
      if (zone === undefined) return
      return reject(554, '5.7.1', ctx.config.routes[zone] ?? ctx.config.main.text)
    },
    rcpt(ctx, rcpt) {
      const { aliases } = ctx.config.files.aliases
      const target = aliases[rcpt.address.address]
      if (target !== undefined) ctx.txn.envelope.replaceRecipient(ctx.txn.rcpts.length - 1, parseAddress(target))
      const max = ctx.config[rcpt.address.host ?? '']?.max ?? ctx.config.main.max
      if (ctx.txn.rcpts.length > max) return tempfail(452, '4.5.3', 'Too many recipients')
    },
  },
})
```

- `file` et `schema` désignent le fichier principal, comme plus haut. `ctx.config` est son instantané, avec
  `ctx.config.files.<name>` pour chaque entrée de `files`.
- `files` nomme les autres fichiers. `format` dit comment on lit un fichier et fixe le type de `ctx.config.files.<name>` :

  | `format` | Type | Lu comme |
  | -------- | ---- | -------- |
  | `list` | `readonly string[]` | lignes rognées; lignes vides et commentaires `#` ignorés |
  | `value` | `string \| null` | la première ligne qui n’est pas un commentaire |
  | `data` | `readonly string[]` | chaque ligne telle qu’écrite |
  | `json`, `yaml`, `hjson`, `ini` | `unknown`; avec un `schema`, son type de sortie | analysé; le `schema` accepte les mêmes formes que celui du fichier principal |

- `defaults` est le dossier de configuration propre au module, un chemin ou une URL `file:`. Le serveur lit d’abord chaque
  fichier du module dans ce dossier, puis superpose le fichier de l’exploitant. Les fichiers ini, json et yaml fusionnent clé par
  clé : `[routes]` contient les entrées livrées et celles de l’exploitant. Un fichier `list`, `value` ou `data` ne fusionne pas :
  le fichier de l’exploitant remplace celui qui est livré. Le module livre ce dossier avec son code.
- `routes: 'map<string>'` est une section dont les clés sont des données. `'*'` est la forme de toutes les autres sections, une
  par domaine ici, et ces sections reviennent sous leur propre nom. `keys` est une section de clés nues. Le
  [README de @haraka/config](https://github.com/haraka/haraka-config#schema-api) décrit les trois.
- `files` est un nom de section réservé : `definePlugin` lève une erreur quand le schéma principal en a une et que le module
  déclare `files`.
- Les variables d’environnement n’en fixent aucune : ni les fichiers supplémentaires, ni les entrées de `map`, de `keys` ou de `'*'`.

Les valeurs par défaut livrées, `plugins/dnsbl_lite/config/dnsbl_lite.ini` :

```ini
[main]
text = Listed by the shipped defaults

[routes]
198.51.100. = Documentation range, shipped
```

`plugins/dnsbl_lite/config/dnsbl_lite.zones` :

```list
198.51.100.
```

`plugins/dnsbl_lite/config/dnsbl_lite.aliases.json` :

```json
{
  "aliases": {
    "postmaster@example.com": "ann@example.com"
  }
}
```

Le `config/dnsbl_lite.ini` de l’exploitant :

```ini
[main]
max = 2

[routes]
203.0.113. = Listed by the operator

[example.com]
max = 1
```

`config/dnsbl_lite.zones` :

```list
# one client address prefix per line
203.0.113.
192.0.2.
```

Le module refuse alors `203.0.113.x` avec `Listed by the operator` (la route de l’exploitant), refuse `192.0.2.x` avec `Listed by
the shipped defaults` (`main.text` vient des valeurs par défaut, `max` de l’exploitant) et laisse passer `198.51.100.x` : le
fichier de zones de l’exploitant a remplacé la liste livrée. `postmaster@example.com` est dirigé vers `ann@example.com`, d’après
le `dnsbl_lite.aliases.json` livré.

### Fichiers manquants, invalides ou modifiés {#missing-invalid-and-changed-files}

- Un fichier supplémentaire manquant vaut la valeur vide de son format : `[]` pour `list` et `data`, `null` pour `value`,
  `{}` pour les autres (un `schema` voit ce `{}`). Avec `required: true`, le démarrage échoue et nomme le module et le fichier.
  Un fichier principal manquant donne les valeurs par défaut du schéma, comme avant.
- Un fichier présent mais invalide fait échouer le démarrage, en nommant le module, le fichier et la clé :
  `plugin dnsbl_lite: dnsbl_lite.aliases.json: aliases.sales: expected an email address`.
- Un module a un seul instantané de tous ses fichiers. Une bonne modification de n’importe quel fichier remplace tout
  l’instantané et exécute `env.onReload` une fois. Une modification invalide de n’importe quel fichier conserve le dernier bon
  instantané de tous, et le journal nomme le fichier et la clé. Le serveur surveille chaque fichier du module. Il relit le
  dossier `defaults` lors d’un rechargement, mais ne le surveille pas : une modification à cet endroit demande un redémarrage.

### Mode bibliothèque {#library-mode}

Avec `createServer({ config })`, la configuration est faite d’objets. Le fichier principal porte son nom sans extension, comme
avant; un fichier supplémentaire porte son nom complet, et sa valeur est un tableau pour `list` et `data`, une chaîne pour
`value` et un objet pour les autres formats. Le dossier `defaults` n’est pas lu : les objets forment toute la configuration.

`library.ts` :

```ts
import type { createServer } from 'haraka'

type Config = Parameters<typeof createServer>[0]['config']

export const libraryConfig: Config = {
  smtp: { main: { host_list: 'example.com' }, 'listener:mx': { host: '127.0.0.1', port: 0, tls: 'none' } },
  http: { main: { enabled: false } },
  log: { main: { level: 'emerg' } },
  me: 'mx.test',
  plugins: ['dnsbl_lite', 'capture'],
  dnsbl_lite: { main: { max: 5 }, routes: { '203.0.113.': 'Listed here' } },
  'dnsbl_lite.zones': ['203.0.113.', '198.51.100.'],
  'dnsbl_lite.aliases.json': { aliases: { 'sales@example.com': 'bob@example.com' } },
}
```

### Vérifier les fichiers {#checking-the-files}

`haraka config check` valide chaque fichier supplémentaire de chaque module natif configuré comme le fichier principal, et
nomme le module et le fichier dans une erreur. Une clé ou une section qu’aucune entrée du schéma, `map`, `keys` ou `'*'` ne
réclame est un avertissement, pas une erreur, car v3 l’ignorait et le serveur aussi. Un `dnsbl_lite.ini` avec `tex = x` sous
`[main]` et `maxx = 4` sous `[example.com]` :

```text
config OK (/etc/haraka/config)
warning: dnsbl_lite.ini line 2: [main] tex: unknown key (plugin dnsbl_lite); did you mean text?
warning: dnsbl_lite.ini line 7: [example.com] maxx: unknown key (plugin dnsbl_lite); did you mean max?
listeners: mx 127.0.0.1:0
```

Seules les clés ini sont vérifiées ainsi : les valeurs d’un fichier json ou yaml le sont, et la vérification précise que ses clés ne le sont pas.

## Redis {#redis}

Un module d’extension qui garde un état entre les connexions et les processus de travail, comme un compteur ou une liste
d’expéditeurs connus, demande le service Redis. Le serveur le fournit : le module importe `redisServiceRef` depuis `haraka`
et obtient le client par `env.services` ou [`ctx.services`](../../../reference/generated/objects.md#services) (en anglais). Valkey convient aussi.

Le module `conn_count` refuse les connexions d’une adresse au-delà de `max` en `window` secondes. `plugins/conn_count.ts` :

```ts
import { definePlugin, redisServiceRef, tempfail } from 'haraka'

export default definePlugin({
  name: 'conn_count',
  config: {
    file: 'conn_count.ini',
    schema: { main: { max: 'int=3', window: 'int=60' } },
  },
  hooks: {
    async connect(ctx) {
      const redis = ctx.services.get(redisServiceRef)
      const key = `conn_count:${ctx.session.remote.ip}`
      const [count] = await redis.multi().incr(key).expire(key, ctx.config.main.window).exec()
      if (count > ctx.config.main.max) return tempfail(421, '4.7.0', 'Too many connections from your address')
    },
  },
})
```

`conn_count.ini` :

```ini
[main]
max = 3
window = 60
```

`multi()` envoie les deux commandes en une seule transaction. Chaque nouvelle connexion relance l’expiration : une adresse
qui continue de se connecter reste comptée.

### Où se trouve le serveur {#where-the-server-is}

Le serveur lit `redis.ini`, le fichier du `haraka-plugin-redis` de v3 : une installation v3 garde son fichier.
`config/redis.ini` :

```ini
[server]
host = 127.0.0.1
port = 6379
db = 2

[opts]
password = secret
```

- Clés de `[server]` : `host` (`127.0.0.1`), `port` (`6379`), `db` (le `database` de v3 est lu aussi; 0 par défaut),
  `username`, `password`.
- `[opts]` accepte `username`, `password`, `db` et `database`, comme en v3. Une clé de `[server]` l’emporte.
- `[pubsub]` et les options de socket de node-redis (`path`, `tls`, …) ne sont pas lues. La connexion est en TCP simple,
  vers un seul serveur : ni TLS, ni Cluster, ni Sentinel.
- Une modification du fichier s’applique sans redémarrage. Un nouvel hôte, un nouveau port ou une nouvelle identité fait
  que la commande suivante se connecte au nouveau serveur.

### Ce que fait le client {#what-the-client-does}

- Le serveur se connecte quand un module exécute sa première commande. Si aucun module ne demande Redis, le serveur
  n’ouvre aucune connexion.
- Chaque processus de travail a sa propre connexion.
- Les réponses sont des chaînes. Une valeur est stockée telle qu’on la donne : un nombre est stocké en chiffres, et rien
  n’est converti en JSON ni depuis JSON.
- Si la connexion tombe, le client se reconnecte avec un délai croissant (de 100 ms à 5 s). Les commandes échouent
  aussitôt pendant l’attente. Une commande en cours quand la connexion tombe échoue aussi, et Redis a pu l’exécuter.
- Une commande est rejetée avec une `HarakaError`. `REDIS_COMMAND` signifie que Redis l’a refusée (mauvais type, erreur de
  syntaxe). `REDIS_UNAVAILABLE` signifie qu’il n’y a pas de réponse (`temporary` est vrai) et nomme l’hôte et le port. Un
  crochet qui lève une erreur reçoit le [451](#the-native-plugin) habituel, ou 421 depuis `connect`.
- Le serveur ferme la connexion à l’arrêt, après les commandes en cours.

### Les commandes {#commands}

Des méthodes typées, dont les clés sont des `string`; la valeur de `set` et de `hset` peut être une chaîne ou un nombre :

| Méthode | Redis | Réponse |
| ------- | ----- | ------- |
| `get(key)` | GET | `string \| null` |
| `set(key, value, ttlSeconds?)` | SET [EX] | |
| `del(...keys)` | DEL | nombre de clés supprimées |
| `incr(key, by = 1)` | INCRBY | le nouveau `number`; aucune expiration n’est posée |
| `expire(key, seconds)` | EXPIRE | `boolean` |
| `ttl(key)` | TTL | secondes; -1 sans expiration, -2 sans clé |
| `mget(...keys)` | MGET | `(string \| null)[]` |
| `hget(key, field)` | HGET | `string \| null` |
| `hset(key, { field: value })` | HSET | nombre de nouveaux champs |
| `hgetall(key)` | HGETALL | `Record<string, string>`, `{}` sans clé |
| `hincrby(key, field, by = 1)` | HINCRBY | le nouveau `number` |
| `hdel(key, ...fields)` | HDEL | nombre de champs supprimés |

`command(['ZADD', key, 1, 'member'])` exécute toute autre commande et renvoie sa réponse brute. `multi()` met en file les
mêmes méthodes et `command`, et `exec()` renvoie les réponses dans l’ordre, chacune typée comme sa méthode. Une commande
qui échoue fait rejeter `exec()`, et les autres ont été exécutées : Redis n’annule rien.

Un module d’extension qui a besoin de publication-abonnement ou d’une fonction de Redis hors de ce client garde sa propre
bibliothèque.

## Un module d’extension de service : appels vidéo pour les réservations {#a-service-plugin-video-calls-for-bookings}

Un module d’extension peut aussi fournir un service que d’autres parties du serveur demandent par une référence typée. Les
appels vidéo des pages de réservation en sont un : le moteur demande au service `video.provider` une salle par
réservation, et l’URL pour la rejoindre. Le contrat se trouve dans `haraka` :

<!-- prettier-ignore -->
```ts
export interface VideoBooking {
  readonly id: string        // the booking's stable id: its token's random part
  readonly slug: string      // the page's address, or `ev` for an event's meeting: the join paths are /book/<slug>/…
  readonly token: string     // the visitor's signed token
  readonly title: string
  readonly start: number     // epoch ms
  readonly end: number
  readonly timeZone: string
}
export type VideoRole = "host" | "guest";
export interface VideoMeeting {
  readonly hostPath: string;   // /book/<slug>/h/<token>
  readonly guestPath: string;  // /book/<slug>/j/<token>
}
export interface VideoProvider {
  readonly id: string;
  meeting(booking: VideoBooking, signal?: Cancellable): Promise<VideoMeeting>;
  join(booking: VideoBooking, role: VideoRole, signal?: Cancellable): Promise<string>;
}
export const videoProviderRef = createServiceRef<VideoProvider>("video.provider");
```

`meeting` renvoie les deux chemins de la réservation : le noyau les sert tous les deux, vérifie le jeton et la fenêtre
horaire, et n’appelle `join` qu’ensuite. Le fournisseur ne voit donc jamais de session, et l’URL de sa salle n’apparaît pas
dans l’invitation. Levez `new VideoProviderError("unavailable", "…")` quand aucune salle n’est disponible pour le moment :
la réservation se poursuit sans appel. Renvoyez les chemins comme ci-dessus; tout autre chemin est refusé, parce que
l’invitation le contient. L’appel vidéo d’un événement du calendrier se demande de la même façon, avec l’adresse de page
`ev` et le titre, les heures et le fuseau de l’événement.

Un fournisseur qui n’a besoin d’aucun service de salles (les salles de Jitsi sont nommées, non créées) tient en quelques
lignes :

```ts
import { definePlugin, joinPaths, videoProviderRef } from "haraka";

export default definePlugin({
  name: "jitsi",
  setup(env) {
    env.provideService(videoProviderRef, {
      id: "jitsi",
      meeting: async (b) => joinPaths(b.slug, b.token),
      join: async (b, role) =>
        `https://meet.example/${role === "host" ? "moderated/" : ""}${b.id}`,
    });
  },
});
```

Un seul fournisseur par serveur : un deuxième `provideService(videoProviderRef, …)` fait échouer le démarrage avec
`service video.provider is provided by jitsi and zoom`. Ajoutez le module d’extension à `config/plugins` et redémarrez.

## Points d’extension {#extension-points}

Un module d’extension qui déclare `extends: ['haraka']` peut enrichir ce que le serveur offre lui-même.
`env.extensionPoint(point)` renvoie l’API d’un point que le serveur publie; le `setup` du module d’extension s’exécute avant
le démarrage des services du serveur.

| Point (`import` depuis `haraka`)   | Ajoute                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `adminRoutesExtensionPoint`        | des routes dans l’API d’administration : [Étendre l’API](extending-the-api.md) |
| `backupContributorsExtensionPoint` | la sauvegarde d’un magasin de données que le module d’extension conserve |
| `certStoresExtensionPoint`         | une source de certificats TLS                                            |

haraka-suite ajoute `storeDriversExtensionPoint` (depuis `haraka-suite/store`) : des pilotes de magasins de données, par nom.

## Sauvegarder ce qu’un module d’extension stocke {#backing-up-what-a-plugin-stores}

`haraka backup` connaît les magasins de données livrés avec Haraka. Un module d’extension qui conserve ses propres données,
dans un serveur de base de données ou dans des fichiers, ajoute un contributeur, et la sauvegarde les couvre alors : la
destination, les jeux de sauvegarde datés, la conservation, la planification, l’alerte d’échec et la pause du
ramasse-miettes des blobs restent du ressort de la commande.

<!-- prettier-ignore -->
```ts
import { definePlugin, backupContributorsExtensionPoint } from "haraka";

export default definePlugin({
  name: "my-store-backup",
  extends: ["haraka"],
  setup(env) {
    env.extensionPoint(backupContributorsExtensionPoint).add({
      name: "my-store",
      version: 1,
      phase: "database",
      covers: ["store.driver:my-store"],
      targets: async () => [],
      async backup(ctx, sink) {
        const dump = path.join(sink.scratch, "my-store.dump");
        await dumpMyStore(dump); // consistent as of one moment
        await sink.file("my-store.dump", dump);
        sink.note("rows", await countRows());
      },
      async restore(ctx, source) {
        await source.readFile("my-store.dump", path.join(ctx.root, "restore", "my-store.dump"));
        await loadMyStore(path.join(ctx.root, "restore", "my-store.dump"));
      },
      async verify() {
        return (await checkMyStore()) ? [] : ["my-store is damaged"];
      },
    });
  },
});
```

- `phase` ordonne l’exécution : les contributeurs `database` d’abord, puis `blob`, puis `file`; au sein d’une phase, selon
  l’ordre d’enregistrement (`fallback: true` s’exécute en dernier, pour un contributeur qui prend ce que les autres ont
  laissé). Le ramasse-miettes est suspendu dès avant le premier contributeur `database` et jusqu’à la fin du dernier
  contributeur `blob`; un magasin de blobs copié dans sa phase contient donc tous les blobs que nomment les copies de la
  base de données. Un magasin qui n’est ni une base de données ni un magasin de blobs utilise `file`.
- `covers` énumère les pilotes qu’il sauvegarde sous la forme `<kind>:<name>` : `store.driver`, `store.blob`, `directory`,
  `queue`, `lists`, `suppression` et `bulk-inject`. Quand la configuration choisit un pilote qu’aucun contributeur ne
  couvre, la sauvegarde échoue avant de rien copier, sauf si `[backup] skip` le nomme.
- `sink.file(name, source)` copie un fichier local dans le jeu de sauvegarde; préparez d’abord un vidage dans
  `sink.scratch`. `sink.shared(area, name, source)` copie une seule fois un fichier à écriture unique dans une zone que tous
  les jeux partagent : un nom déjà présent avec la même taille est ignoré. `sink.note` consigne des détails dans le manifeste
  et `source.notes` les relit. `toName` et `fromName` convertissent un chemin en nom relatif à `ctx.root`, et inversement.
- `targets` énumère les chemins absolus dans lesquels une restauration écrit. Une restauration refuse de s’exécuter quand
  l’un d’eux n’est pas vide.
- `restore` ne s’exécute que pour les contributeurs nommés dans le manifeste du jeu, dans le même ordre de phases, et échoue
  quand l’un d’eux n’est pas installé ou est plus ancien que le jeu (`version`). `ctx.config` est vide pendant une
  restauration : utilisez les noms et les notes.
- `verify` renvoie les problèmes qu’il trouve dans ce que `restore` a écrit.

Une exception dans `backup` fait échouer l’exécution et laisse le jeu incomplet : `latest.txt` nomme toujours le précédent.

`haraka backup` et `haraka restore` n’exécutent aucun serveur : ils chargent les modules d’extension de `config/plugins` qui
étendent `haraka` et exécutent leur `setup`, avec les points d’extension d’un serveur publiés et rien d’autre de démarré.
Une restauration lit `config/plugins` et les paramètres des modules d’extension dans le jeu; une nouvelle machine a donc
besoin du module d’extension installé (dans `plugins/` ou `node_modules`) et d’aucune configuration. Un module d’extension
introuvable, ou dont le `setup` lève une exception, est ignoré avec un seul avertissement. La sauvegarde échoue alors pour
un pilote qu’il devait couvrir (`X has no backup contributor`). Une restauration n’échoue que si le manifeste du jeu nomme
un contributeur qu’aucun module d’extension chargé n’a enregistré, et le message nomme les modules d’extension ignorés; un
module d’extension qui n’a aucun contributeur ne peut pas empêcher une restauration.

## Le même module d’extension, dans le style v3 {#the-same-plugin-v3-style}

Les modules d’extension v3 s’exécutent tels quels sur v4. Voici `subject_filter` dans l’API v3, sous le nom
`plugins/subject_filter.js` (supprimez le `.ts` : il l’emporte sur le `.js`) :

```js
exports.register = function () {
  this.load_subject_filter_ini();
  this.register_hook("data_post", "check_subject");
};

exports.load_subject_filter_ini = function () {
  this.cfg = this.config.get("subject_filter.ini", () =>
    this.load_subject_filter_ini(),
  );
};

const list = (value) =>
  (value ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

exports.check_subject = function (next, connection) {
  const txn = connection.transaction;
  const subject = (txn.header.get_decoded("Subject") ?? "").toLowerCase();
  const word = list(this.cfg.main.words).find((w) => subject.includes(w));
  if (!word) return next();
  txn.results.add(this, { fail: word });
  const strict = list(this.cfg.main.strict);
  txn.rcpt_to = txn.rcpt_to.filter(
    (rcpt) => !strict.includes(rcpt.address.toLowerCase()),
  );
  next();
};
```

Le même test réussit une fois qu’il cesse d’importer le module d’extension et ne passe que `capture` par valeur : le serveur
trouve `subject_filter` dans `plugins/` par son nom, comme en production.

- `this.config.get` lit le même fichier, sans schéma : chaque valeur est une chaîne, le module d’extension découpe donc
  lui-même les listes, et un booléen doit être déclaré (`{ booleans: ['+main.enabled'] }`).
- `rcpt.address` est une chaîne, comme dans Haraka 3.x. Un module d’extension dont le code appelle l’ancienne
  méthode `address()` reçoit des adresses de cette forme comme arguments de crochet.
- La suite de tests d’un module d’extension v3 s’exécute sur `@haraka/test-fixtures`, le remplaçant direct fourni par v4
  ([README des tests](../../../../packages/kernel/testing/README.md), en anglais).

Ce qui change pour les modules d’extension v3 sur v4, comme un plantage qui devient un `451` :
[v3-to-v4.md](../../../../packages/kernel/haraka/v3-to-v4.md#plugins) (en anglais).
Pour en passer un à l’API native : [Porter un module d’extension v3](porting-from-v3.md).
