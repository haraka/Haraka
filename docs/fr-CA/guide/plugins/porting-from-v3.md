---
sourceHash: "7f79192748de"
sections:
  "porting-a-v3-plugin": "9bb5628ac872"
  "five-silent-traps": "c5e55ee7b340"
  "three-more-traps": "8a4c1f776d8f"
  "the-objects": "9f72f02a0bb4"
  "answering": "442e6d403b00"
  "config": "de242e0892f9"
  "notes-and-results": "a40aef72fd87"
  "headers": "735e199180b1"
  "the-envelope": "ffc2bdddd79d"
  "no-native-twin-yet": "400baf387af6"
status: machine
translatedBy: agent-doc-b-porting
---

# Porter un module d’extension v3 {#porting-a-v3-plugin}

Les modules d’extension v3 s’exécutent tels quels sur v4 : la couche héritée les charge depuis `plugins/` et `node_modules/`
([parité](../../reference/v3-plugin-parity.md)). Cette page explique comment en passer un à l’API native. Les modules
natifs et v3 se mélangent dans un même `config/plugins` et partagent notes et résultats.

[Écrire un module d’extension](writing.md) construit `subject_filter` dans les deux styles ([natif](writing.md#the-native-plugin),
[de style v3](writing.md#the-same-plugin-v3-style)). Les objets qu’un gestionnaire manipule sont dans la
[référence des objets](../../../reference/generated/objects.md) (en anglais), les crochets dans la
[référence des crochets](../../../reference/generated/hooks.md) (en anglais).

La logique d’un crochet se porte presque ligne à ligne. Ce qui change : la façon dont un crochet répond, l’endroit où se
trouvent ses objets, la lecture de la configuration, et quelques noms qui ont gardé leur graphie en changeant de sens. Les
exemples de cette page sont des fichiers exécutés dans `packages/kernel/haraka/test/docs/porting-from-v3`.

## Cinq pièges silencieux {#five-silent-traps}

Un portage peut passer la vérification des types, s’exécuter et se comporter autrement. Node retire les types sans les
vérifier : lancez `npx tsc --noEmit` sur un module porté. Il attrape le piège 3 et, plus bas, ceux de `rcpt.address` et de
`this`. Il n’attrape pas les pièges 1, 2, 4 et 5.

### 1. Une exception donne un 451 {#1-a-throw-is-a-451}

En v3, un crochet qui levait une exception continuait comme s’il avait appelé `next()`. Sur v4, une exception, une promesse
rejetée ou un dépassement de délai répond `451` (`421` à la connexion), aussi pour un module v3 sur la couche héritée
([v3 vers v4](../../../../packages/kernel/haraka/v3-to-v4.md#plugins), en anglais). Un portage qui plante sur un message
que v3 laissait passer le reporte maintenant.

```js
exports.hook_data_post = function (next, connection) {
  JSON.parse(connection.transaction.header.get('X-Tag'))
  next()
}
```

Pour un module consultatif, mettez `on_error: 'continue'`, ou `on_error=continue` sur sa ligne de `config/plugins` : le
plantage est journalisé et le courriel continue. Sinon, interceptez ce qui peut échouer.

```ts
export default definePlugin({
  name: 'trap_throw',
  on_error: 'continue',
  hooks: {
    data_post(ctx) {
      JSON.parse(ctx.headers.first('X-Tag') ?? '')
    },
  },
})
```

### 2. Une décision non retournée est perdue {#2-a-decision-that-is-not-returned-is-lost}

Un module v3 qui oubliait `return` devant `next(DENY, …)` fonctionnait quand même : le premier `next` répondait et les
suivants étaient ignorés. En v4, une décision est une valeur. [`reject(…)`](../../../reference/generated/objects.md#reject) (en anglais) sans `return` ne fait rien, le crochet se termine
sans décision et le message est accepté (`250`).

```js
if (subject.includes('lottery')) next(DENY, 'No lottery')
next()
```

```ts
if (subject.includes('lottery')) return reject(550, '5.7.1', 'No lottery')
```

### 3. `headers.get` renvoie un tableau {#3-headersget-returns-an-array}

`header.get(name)` de v3 renvoie une seule chaîne : toutes les valeurs, jointes par un saut de ligne et chacune avec son
saut de ligne final, ou `''` quand l’en-tête manque. `ctx.headers.get(name)` renvoie un tableau des valeurs. `first(name)`
renvoie la première valeur sous forme de chaîne, ou `undefined`. `ctx.headers` est un
[`HeaderEditor`](../../../reference/generated/objects.md#headereditor) (en anglais), et
`ctx.headers.get('Subject').toLowerCase()` est une `TypeError` : un `451` pour chaque message.

```js
const subject = connection.transaction.header.get('Subject').toLowerCase()
```

```ts
const subject = (ctx.headers.first('Subject') ?? '').toLowerCase()
```

### 4. `ctx.results` est par message {#4-ctxresults-is-per-message}

`connection.results` de v3 vit aussi longtemps que la connexion et `connection.transaction.results` aussi longtemps que le
message. `ctx.results` ([`PluginResults`](../../../reference/generated/objects.md#pluginresults), en anglais) est le
résultat du message à partir de MAIL FROM, et celui de la connexion avant. Un module qui écrit pour qu’un message ultérieur le
lise utilise `ctx.session.results` ([`ResultStore`](../../../reference/generated/objects.md#resultstore), en anglais), dont le
premier argument est le nom du module.

```js
connection.results.add(this, { pass: 'known' })
```

```ts
ctx.session.results.add(ctx.plugin.name, { pass: 'known' })
```

### 5. Un nom de note n’est pas vérifié {#5-a-note-name-is-not-checked}

`ctx.session.notes` ([`Notes`](../../../reference/generated/objects.md#notes), en anglais) est `connection.notes`, et
`ctx.txn.notes` est `transaction.notes`. Une valeur lue par son nom est `unknown` et aucun nom n’est vérifié : `notes.greted`
donne `undefined` sans que rien n’échoue. [`defineNote`](../../../reference/generated/objects.md#definenote) (en anglais)
fait de la clé une constante, lue avec `notes.get(greeted)` et écrite avec `notes.set(greeted, true)`. Un module v3 lit
toujours la valeur sous le nom de la clé.

```ts
if (ctx.session.notes.greted === true) return reject(550, '5.7.1', 'Already greeted')
```

```ts
const greeted = defineNote<boolean>('greeted', 'session')
```

Plus de détails sur les notes : [Les notes](writing.md#notes).

## Trois autres pièges {#three-more-traps}

- **`rcpt.address` n’est pas une chaîne.** Un gestionnaire `rcpt` v3 recevait l’adresse sous forme de chaîne. Un
  gestionnaire natif reçoit un [`Recipient`](../../../reference/generated/objects.md#recipient) (en anglais), dont `address`
  est une [`Address`](../../../reference/generated/objects.md#address) (en anglais) : `rcpt.address.address` est la chaîne.
  Une comparaison avec une chaîne est fausse pour tous les destinataires : une erreur de type en TypeScript, silencieuse en
  JavaScript.

  ```ts
  if (rcpt.address.address === 'blocked@example.com') return reject(550, '5.7.1', 'Blocked')
  ```

- **Il n’y a pas de `this`.** Un crochet est une fonction de `ctx`. Gardez ce qu’un module conserve dans une variable de
  niveau module, ou fixez-le dans `setup(env)` ([`SetupEnv`](../../../reference/generated/objects.md#setupenv), en anglais)
  quand il dépend de la configuration. Chaque processus de travail a la sienne, comme il avait son `this`.

  ```ts
  const recent = new Set<string>()
  ```

- **Un crochet répond une seule fois.** Il n’y a pas de second `next()`, ni de `next(OK)` suivi d’autre travail. Faites le
  travail avant de retourner. Pour travailler après l’écriture de la réponse, utilisez le crochet `queue_ok` : ses erreurs
  sont seulement journalisées.

  ```ts
  queue_ok(ctx, receipt, reply) {
    answered.push(`${receipt.id} ${reply}`)
  },
  ```

## Les objets {#the-objects}

Un gestionnaire reçoit `ctx` : un [`TransactionContext`](../../../reference/generated/objects.md#transactioncontext)
(en anglais) après MAIL FROM, sinon un [`SessionContext`](../../../reference/generated/objects.md#sessioncontext)
(en anglais). Le `connection` de v3 est
`ctx.session` ([`Session`](../../../reference/generated/objects.md#session), en anglais), `connection.transaction` est
[`ctx.txn`](../../../reference/generated/objects.md#transaction) (en anglais), et `transaction.header` est [`ctx.headers`](../../../reference/generated/objects.md#headereditor) (en anglais). Dans chaque crochet, les types disent lesquels peuvent être `null`.

Les membres les plus utilisés d’abord. Une ligne dont la remarque est vide est identique des deux côtés.

| v3 | natif | Remarque |
| -- | ----- | -------- |
| `connection.notes.greeted` | `ctx.session.notes.greeted` | |
| `transaction.notes.score` | `ctx.txn.notes.score` | JSON seulement : les autres valeurs sont perdues quand le message est mis en file d’attente |
| `transaction.results.get('seed').pass` | `ctx.results.of('seed')?.pass` | `ctx.results.get()` est l’entrée du module lui-même |
| `connection.results.get('seed').fail` | `ctx.session.results.get('seed')?.fail` | |
| `connection.remote.ip` | `ctx.session.remote.ip` | aussi `ctx.remote.ip` |
| `connection.remote.is_private` | `ctx.session.remote.isPrivate` | en camelCase |
| `connection.remote.host` | `ctx.session.remote.host` | |
| `connection.relaying` | `ctx.session.relaying` | en lecture seule |
| `connection.relaying = true` | `ctx.session.setRelaying(true)` | l’affectation lève une erreur |
| `connection.notes.auth_user` | `ctx.session.auth?.username` | [`AuthIdentity`](../../../reference/generated/objects.md#authidentity) (en anglais) ou `null`; la note est toujours fixée pour les modules v3 |
| `transaction.rcpt_to[0].address` | `ctx.txn.rcpts[0]?.address.address` | `rcpts` est en lecture seule |
| `transaction.rcpt_to[0].host` | `ctx.txn.rcpts[0]?.address.host` | |
| `transaction.rcpt_to[0].user` | `ctx.txn.rcpts[0]?.address.user` | |
| `transaction.mail_from.address` | `ctx.txn.mailFrom?.address` | `null` avant MAIL FROM |
| `transaction.header.get('X-A')` | `ctx.headers.first('X-A')` | voir [Les en-têtes](#headers) |
| `transaction.header.get_all('X-A')` | `ctx.headers.get('X-A')` | un tableau sans sauts de ligne finaux |
| `transaction.header.get_decoded('Subject')` | `ctx.headers.decoded('Subject')[0]` | |
| `transaction.add_header('X-End', '1')` | `ctx.headers.add('X-End', '1')` | ajoute à la fin |
| `transaction.add_leading_header('X-Top', '1')` | `ctx.headers.prepend('X-Top', '1')` | insère en haut |
| `transaction.remove_header('X-Old')` | `ctx.headers.remove('X-Old')` | renvoie le nombre retiré |
| `transaction.uuid` | `ctx.txn.id` | |
| `connection.uuid` | `ctx.session.id` | |
| `connection.tls.enabled` | `ctx.session.tls !== null` | |
| `connection.hello.host` | `ctx.session.hello?.host` | `null` avant HELO |
| `connection.local.port` | `ctx.session.local.port` | |
| `transaction.data_bytes` | `ctx.txn.body?.size` | `null` avant DATA |
| `connection.capabilities.push('X-CUSTOM')` | `return [...capabilities, 'X-CUSTOM']` | dans le crochet `capabilities`; une liste courte remplace toute la liste |
| `connection.loginfo(this, 'checked')` | `ctx.log.info('checked', { listener: ctx.session.listener.name })` | un message et des champs |

## Répondre {#answering}

Un crochet retourne sa décision. Ne rien retourner continue, comme `next()`. Les décisions natives n’ont pas de code par
défaut : chaque appel donne le code de réponse et le statut amélioré. Ce que les verdicts v3 envoyaient, mesuré sur la couche
héritée :

| v3 | natif | Réponse |
| -- | ----- | ------- |
| `next(OK)` | `return accept()` | |
| `next(DENY, 'No')` | `return reject(550, '5.7.1', 'No')` | `550 5.7.1`; `554` à la connexion, `554 5.7.1` à DATA |
| `next(DENYSOFT, 'Later')` | `return tempfail(450, '4.7.1', 'Later')` | `450 4.7.1`; `421` à la connexion, `451 4.7.1` à DATA, `450 4.3.0` au crochet `queue` |
| `next(DENYDISCONNECT, 'Goodbye')` | `return reject(550, '5.7.1', 'Goodbye', { disconnect: true })` | le refus, puis la connexion se ferme |
| `next(DENYSOFTDISCONNECT, 'Back later')` | `return tempfail(421, '4.7.1', 'Back later', { disconnect: true })` | `421 4.7.1` |

`next(OK, value)` dans un crochet qui fournit une valeur (`queue`, `lookup_rdns`, `get_mx`) devient `return value`, et
`next(OK)` dans `unrecognized_command` après `connection.respond` devient `return reply(…)`. Chaque crochet liste ce qu’il
accepte dans la [référence des crochets](../../../reference/generated/hooks.md) (en anglais). Les fonctions sont
[`accept`](../../../reference/generated/objects.md#accept) (en anglais), [`reject`](../../../reference/generated/objects.md#reject)
(en anglais) et [`tempfail`](../../../reference/generated/objects.md#tempfail) (en anglais).

## La configuration {#config}

v3 charge la configuration dans `register` et la garde sur `this`, avec une fonction de rechargement. Un module natif
déclare le fichier et son schéma, et `ctx.config` est toujours l’instantané courant : il change entre les phases, donc
aucune fonction de rechargement n’est nécessaire.

```js
this.cfg = this.config.get('config_pair.ini', { booleans: ['+main.enabled', '-main.strict'] }, () =>
  this.load_config(),
)
this.excludes = this.config.get('config_pair.excludes', 'list')
this.banner = this.config.get('config_pair.banner', 'value')
```

```ts
config: {
  file: 'config_pair.ini',
  schema: {
    main: { enabled: 'bool=true', strict: 'bool=false', max: 'int=3', words: 'list=' },
    routes: 'map<string>',
  },
  files: {
    excludes: { file: 'config_pair.excludes', format: 'list' },
    banner: { file: 'config_pair.banner', format: 'value' },
  },
},
```

Les deux lisent les mêmes fichiers et donnent les mêmes valeurs, sauf une liste : `words = a, b` est la chaîne `'a, b'` en
v3 et le tableau `['a', 'b']` dans `ctx.config`.

- La liste `booleans` disparaît : un booléen est `bool` dans le schéma, un nombre `int`, une liste `list`.
- Un fichier plat (`config.get(name, 'list')`, `'value'`, `'data'`) est une entrée de `files`, lue sous
  `ctx.config.files.<name>`. Un second fichier json, yaml ou ini en est une aussi.
- Une section dont les clés sont des données (`[routes]`) est `map<string>`; une section par domaine est `'*'`; des clés
  seules sont `keys`.
- La configuration livrée avec le module va dans `defaults`.
- La fonction de rechargement disparaît. `env.onReload` exécute du code après un rechargement, pour un état dérivé de la
  configuration.

Tout cela, avec `haraka config check` et le mode bibliothèque : [Fichiers de configuration](writing.md#config-files).

## Notes et résultats {#notes-and-results}

Les notes et les résultats écrits par les modules v3 sont ce que lisent les modules natifs, et inversement, comme dans le
tableau ci-dessus. Les clés de note typées et les chemins à points de `notes.get('a.b')` : [Les notes](writing.md#notes).
`results.add`, `push`, `incr` et `has` gardent leur sens v3, sans l’argument du module sur [`ctx.results`](../../../reference/generated/objects.md#pluginresults) (en anglais). Les clés
qu’écrivent les vérifications intégrées pour les lecteurs v3 : [Résultats des modules](../../reference/plugin-results.md).

## Les en-têtes {#headers}

- `ctx.headers.get(name)` renvoie un tableau; `first(name)` la première valeur; `decoded(name)` les valeurs décodées. Les
  valeurs n’ont pas de saut de ligne final. v3 le gardait et joignait les valeurs par un saut de ligne : `get('X-A')`
  valait `'1\n\n2\n'` pour deux champs. `v3HeadersDecoded(ctx.headers)` donne la table décodée de v3.
- `add` ajoute à la fin, comme `transaction.add_header`. `prepend` insère en haut, comme `transaction.add_leading_header`.
  La méthode v3 `transaction.header.add` insère aussi en haut : c’est `prepend`.
- `add`, `prepend` et `insert` lèvent une erreur devant un nom qui n’est pas un nom de champ ou une valeur avec un saut de
  ligne : un `451`.
- `ctx.headers.fields()` liste les champs dans l’ordre.

## L’enveloppe {#the-envelope}

`rcpt_to` est en lecture seule. `rcpt_to.pop()` et `push()` deviennent des appels sur l’
[`EnvelopeEditor`](../../../reference/generated/objects.md#envelopeeditor) (en anglais), que le journal des modifications
enregistre. Construisez la nouvelle adresse avec `buildAddress` ou `parseAddress`, que `haraka` exporte toutes deux.

```js
rcpt.user = rcpt.user.replace(/\+.*$/, '')
```

```ts
for (const [i, { address }] of ctx.txn.rcpts.entries()) {
  const user = (address.user ?? '').replace(/\+.*$/, '')
  if (user !== address.user) ctx.txn.envelope.replaceRecipient(i, buildAddress(user, address.host ?? ''))
}
```

## Sans équivalent natif pour l’instant {#no-native-twin-yet}

- **`this.inherits('auth/auth_base')`.** Un module v3 qui en hérite s’exécute tel quel. Un module de connexion natif
  assemble les pièces lui-même : un `DirectoryBackend` (`name`, `capabilities`, `principal`, `lookup`, `resolveAddress`,
  `domain`, `verifyPassword`), un `Authenticator`, des mécanismes (`plainMechanism`, `loginMechanism`, `cramMd5Mechanism`) et
  `env.provideService(saslServiceRef, createSaslService({ authenticator, mechanisms }))`, tous exportés par `haraka`. Rien
  n’enveloppe encore une seule fonction `check_plain_passwd`. Le module natif
  [`auth/flat_file`](../../../../packages/kernel/haraka/src/plugin-bundled/flat-file.ts) est le modèle à copier.
- **`server.notes` comme bus partagé.** Aucun crochet natif ne reçoit `server`. Une valeur qu’un module garde pour lui est
  une variable de niveau module. Une valeur que d’autres modules utilisent est un service : un module le fournit avec
  `env.provideService(ref, value)`, les autres le lisent avec `ctx.services.get(ref)`. `createServiceRef` fabrique la
  référence.

  ```js
  server.notes.count = 0
  ```

  ```ts
  const counterRef = createServiceRef<{ next(): number }>('porting.counter')
  ```

  ```ts
  env.provideService(counterRef, { next: () => ++count })
  ```

  ```ts
  ctx.services.get(counterRef).next()
  ```

- **`message_stream.pipe`.** Le corps est un flux Web. `Readable.fromWeb` donne un flux Node pour `pipe` et `pipeline`.
  `line_endings: '\n'` devient `lineEndings: 'lf'`, `skip_headers` devient `skipHeaders`.

  ```js
  connection.transaction.message_stream.pipe(sink, { line_endings: '\n', skip_headers: true })
  ```

  ```ts
  await pipeline(Readable.fromWeb(ctx.txn.body.stream({ lineEndings: 'lf', skipHeaders: true })), sink)
  ```

- **Redis.** `inherits('haraka-plugin-redis')` et `server.notes.redis` deviennent `redisServiceRef` : [Redis](writing.md#redis).
- **Les crochets d’envoi.** L’objet `hmail` est `ctx.delivery`
  ([`DeliveryAttempt`](../../../reference/generated/objects.md#deliveryattempt), en anglais : `item`, `attempt`,
  `startedAt`). Les types des crochets (`OutboundHooks`, `DeliveryCtx`, `MxHost`) sont exportés par `haraka`.
  `outbound.send_email` n’a pas d’équivalent en un appel : un module met en file d’attente un `EnqueueRequest` par
  `queueStoreRef`.
- **Aucun équivalent :** `connection.rcpt_count` et `msg_count`, `results.get_all()`, le crochet `log`, et
  `server.http.app` avec `init_http` et `init_wss` (une route est une route d’administration : [Étendre l’API](extending-the-api.md)).
