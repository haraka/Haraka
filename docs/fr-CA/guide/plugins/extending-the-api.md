---
sourceHash: "5ba90e5870a0"
sections:
  "extending-the-api": "ffa35b7f41f1"
  "what-you-can-add": "64f71a21de31"
  "a-route-for-operators": "3dbdc72a06a8"
  "rules-of-admin-routes": "5475d43a3448"
  "a-public-route-or-a-prefix-of-your-own": "73fc39218fe1"
  "what-is-not-possible": "9bcd4d924501"
status: machine
translatedBy: agent-x1-apidocs
---

# Étendre l’API {#extending-the-api}

Ajoutez des routes HTTP à un serveur Haraka v4. Un module d’extension ajoute des routes pour les exploitants. Un service
ajoute ses propres routes, publiques ou destinées aux personnes connectées.

Le serveur a un seul point d’écoute HTTP, que partagent l’API d’administration (`/api/v1`), JMAP, la messagerie Web, DAV et
MCP. Les modules d’extension et les services enrichissent l’API d’administration et le point d’écoute. Les autres API n’ont
aucun point d’extension.

## Ce que vous pouvez ajouter {#what-you-can-add}

| Vous voulez | Utilisez | Qui peut l’appeler |
| ----------- | -------- | ------------------ |
| Une route sous `/api/v1` | Un module d’extension qui ajoute un `AdminRoute` par `adminRoutesExtensionPoint` | Un appelant qui a des informations d’identification d’exploitant |
| Une route publique, une route pour les personnes connectées ou un préfixe à vous | Un fichier de service dans `config/services` qui renvoie un `HttpMount` | `none`, `user` ou `operator`, selon le montage |
| Une métrique ou une ligne de journal | `env.services` et `env.log` dans le `setup` du module d’extension | |

[Ce qui est impossible](#what-is-not-possible) donne le reste.

## Une route pour les exploitants {#a-route-for-operators}

Le module d’extension `hello_api` ajoute `GET /api/v1/x/hello/:name` et `POST /api/v1/x/echo`. Le message d’accueil vient de
son fichier de configuration. Un compteur apparaît dans les métriques.

`plugins/hello_api.ts` :

```ts
import { adminRoutesExtensionPoint, definePlugin, metricsServiceRef } from 'haraka'

export default definePlugin({
  name: 'hello_api',
  extends: ['haraka'],
  config: {
    file: 'hello_api.ini',
    schema: { main: { greeting: 'string=Hello' } },
  },
  setup(env) {
    let greeting = env.config.main.greeting
    env.onReload((config) => {
      greeting = config.main.greeting
    })
    const calls = env.services
      .get(metricsServiceRef)
      .counter('hello_api_calls_total', 'Calls to /api/v1/x/hello', ['name'])
    const routes = env.extensionPoint(adminRoutesExtensionPoint)

    routes.add({
      method: 'GET',
      path: '/x/hello/:name',
      scope: 'operator',
      handle(_request, params) {
        const name = params.name as string
        calls.inc({ name })
        env.log.info(`hello for ${name}`)
        return Response.json({ message: `${greeting}, ${name}` })
      },
    })

    routes.add({
      method: 'POST',
      path: '/x/echo',
      scope: 'operator',
      async handle(request) {
        const body = await request.json().catch(() => null)
        if (body === null || typeof body !== 'object') {
          return Response.json({ error: 'expected a JSON object' }, { status: 400 })
        }
        return Response.json(body, { status: 201 })
      },
    })
  },
})
```

`config/hello_api.ini` :

```ini
[main]
greeting = Hello
```

`config/plugins` :

```text
hello_api
```

- `extends: ['haraka']` est obligatoire. Sans lui, `setup` échoue avec `EXTENSION_POINT_DENIED` et le serveur ne démarre
  pas.
- `path` est relatif à `/api/v1`. `:name` correspond à un seul segment du chemin et arrive décodé dans `params`.
- `handle(request, params)` reçoit une `Request` standard et renvoie une `Response`, ou une promesse de celle-ci.
- `scope` note à qui la route est destinée. Il ne change rien : le serveur exige des informations d’identification d’exploitant sur chaque
  route d’administration.
- `env.onReload` s’exécute après chaque rechargement réussi de `config/hello_api.ini`.
- `metricsServiceRef` donne le registre de métriques du serveur. Le compteur apparaît dans `/api/v1/metrics` sous le nom
  `haraka_hello_api_calls_total`.

### L’essayer {#test-it}

`test/hello_api.test.ts` :

```ts
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createServer, httpDispatchRef, type Server } from 'haraka'
import helloApi from '../plugins/hello_api.ts'

describe('hello_api', () => {
  let server: Server
  before(async () => {
    server = await createServer({
      config: {
        http: { main: { enabled: false } },
        log: { main: { level: 'emerg' } },
        hello_api: { main: { greeting: 'Hi' } },
        plugins: ['hello_api'],
      },
      plugins: [helloApi],
    })
  })
  after(() => server.close())

  const call = (path: string, init: RequestInit = {}, token = server.adminToken) =>
    server.services.get(httpDispatchRef)(
      new Request(`http://localhost/api/v1${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}` },
      }),
    )

  it('greets the name in the path', async () => {
    const response = await call('/x/hello/Ann')
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { message: 'Hi, Ann' })
  })

  it('refuses a caller without the admin token', async () => {
    assert.equal((await call('/x/hello/Ann', {}, 'wrong')).status, 401)
  })

  it('echoes a JSON object and refuses anything else', async () => {
    const ok = await call('/x/echo', { method: 'POST', body: '{"a":1}' })
    assert.deepEqual([ok.status, await ok.json()], [201, { a: 1 }])
    const bad = await call('/x/echo', { method: 'POST', body: 'nope' })
    assert.deepEqual([bad.status, await bad.json()], [400, { error: 'expected a JSON object' }])
  })
})
```

Le test exécute le vrai serveur dans le même processus. `http: { main: { enabled: false } }` n’ouvre aucun point d’écoute, et
`httpDispatchRef` envoie une requête par le même routage et les mêmes vérifications d’identification qu’un socket. Pour tester
par un socket, définissez `http: { main: { port: 0 } }`, appelez `server.listen()` et utilisez `server.http.port`. Dans les deux
cas, le jeton est `server.adminToken`.

`@haraka/testing` n’a pas d’outil pour HTTP, et `createTestKernel` n’exécute aucun serveur. Exécutez le test avec
`node --test`.

### L’appeler {#call-it}

Le jeton est `http.ini [admin] token`, ou le fichier `data/admin.token` de l’installation
([Administration](../README.md#admin)). Le point d’écoute est `http.ini [main] host` et `port`, `127.0.0.1:8080` par défaut.

```sh
TOKEN=$(sudo -u haraka cat /srv/haraka/data/admin.token)
curl -H "Authorization: Bearer $TOKEN" http://127.0.0.1:8080/api/v1/x/hello/Ann
curl -H "Authorization: Bearer $TOKEN" -d '{"a":1}' http://127.0.0.1:8080/api/v1/x/echo
```

```json
{"message":"Hello, Ann"}
```

```json
{"a":1}
```

Dans haraka-suite, une personne connectée à l’interface d’administration avec le rôle `operator` est acceptée, comme le
jeton. Une personne connectée sans ce rôle reçoit 403.

## Règles des routes d’administration {#rules-of-admin-routes}

**Chemin**

- Les routes sont sous `/api/v1`. Un module d’extension ne peut pas s’enregistrer sous un autre préfixe, donc il n’y a pas
  de `/api/v2`.
- `:name` correspond à un segment. Il n’y a pas de caractère générique. La casse compte. Une barre oblique finale est
  ignorée dans la route et dans la requête. La chaîne de requête ne fait pas partie du chemin : lisez
  `new URL(request.url).searchParams`.
- Tout caractère hors de `:name` est littéral : `.` et `+` ne correspondent qu’à eux-mêmes. La comparaison porte sur le
  chemin tel qu’il est envoyé : une route qui contient un caractère qu’une URL encode (espace, `?`, `^`, `{`, `}`) n’est
  jamais atteinte.
- Choisissez votre propre premier segment (`/x/…`, ou le nom du module d’extension). Les routes du noyau sont `livez`,
  `readyz`, `metrics`, `explain`, `queue` et `outbound`. Les services montent `directory`, `me`, `bans`, `accounts`,
  `oauth`, `lists`, `retention`, `onboard`, `todo`, `inject`, `store` et `suppression`.

**Méthodes**

- `GET`, `POST`, `PUT`, `PATCH` et `DELETE`. Un même chemin peut avoir une route pour chacune.
- Un chemin sans route pour la méthode répond 405 `{"error":"method not allowed"}`. Cela comprend `HEAD` et `OPTIONS`. Un
  chemin sans route répond 404 `{"error":"not found"}`.

**Collisions**

Rien ne signale une collision. La requête va à la première correspondance :

- Les routes du noyau viennent d’abord, puis celles des modules d’extension dans l’ordre de leur démarrage. Une route de module
  d’extension qui a le chemin et la méthode d’une route du noyau ou d’un module précédent ne s’exécute jamais.
- Un montage au préfixe plus long l’emporte sur l’API d’administration. Quand un service monte `/api/v1/directory`, une
  route à `/directory/x` ne reçoit jamais de requête.

**Qui peut appeler**

- Chaque route d’administration exige des informations d’identification d’exploitant : `Authorization: Bearer <admin token>`, ou la connexion
  Web d’une personne exploitante. Sans elles, la réponse est 401 (`WWW-Authenticate: Bearer`). Aucune adresse n’est de
  confiance, localhost compris.
- Un module d’extension ne peut pas rendre publique une route d’administration. Les sondes `livez`, `readyz` et `metrics`
  sont les seuls chemins sans informations d’identification, et ils sont fixes.
- `handle` ne reçoit aucune identité. La ligne de vérification du serveur et sa métrique `admin_actions_total` ne sont pas
  offertes aux modules d’extension : consignez et comptez dans le module.

**Requête et réponse**

- Le corps est limité à 1 Mio sur chaque route d’administration. Un corps plus gros reçoit 413. Un client qui cesse
  d’envoyer est abandonné après `http.ini [main] body_idle_timeout`.
- Analysez le corps vous-même. `request.json()` lève une exception sur du JSON invalide : interceptez-la et répondez 400,
  comme le fait l’exemple. Un gestionnaire qui lève une exception répond 500 `internal error` en texte brut et consigne
  l’erreur.
- N’importe quel type de contenu. Le serveur ajoute `X-Content-Type-Options: nosniff` et `X-Frame-Options: DENY`, sauf si
  la réponse les définit.
- Une `Response` dont le corps est un `ReadableStream` est diffusée en continu. `request.signal` s’interrompt quand le
  client part.
- Il n’y a pas de CORS. `OPTIONS` répond 405 et aucun en-tête `Access-Control-*` n’est envoyé, donc une page d’une autre
  origine ne peut pas appeler une route d’administration.

**Limites**

- Il n’y a ni limite par route, ni limite de concurrence, ni limitation des jetons erronés. `http.ini [main]` limite le
  point d’écoute : `max_connections`, `max_connections_per_ip`, `request_timeout`, `headers_timeout` et
  `body_idle_timeout`.
- `rateLimiterServiceRef` existe, et le serveur n’en fournit aucune implémentation.

**Métriques et journaux**

- `haraka_http_requests_total` et `haraka_http_request_duration_seconds` comptent les routes d’administration sous
  l’unique étiquette `mount="/api/v1"`.
- `http.ini [main] access_log = true` écrit une ligne par requête : méthode, chemin sans la chaîne de requête, état et
  durée.
- Les lignes de `env.log` ont la portée `boot` et le module d’extension comme origine.

**Rechargement et processus de travail**

- Un rechargement de la configuration garde toutes les routes et appelle `env.onReload`. Un module d’extension ajouté à
  `config/plugins` ou retiré de ce fichier prend effet au redémarrage suivant. Une route ne peut pas être retirée pendant
  que le serveur tourne.
- Avec smtp.ini `nodes` supérieur à 0, chaque processus de travail charge le module d’extension et sert la route, donc une
  requête peut arriver à n’importe lequel. La mémoire que le gestionnaire garde est propre à chaque processus.

**Où elle est servie**

- Sur le point d’écoute partagé (`http.ini [main] host`, `port`, `tls`). Il n’y a pas de point d’écoute d’administration
  distinct.
- Avec `[main] enabled = false`, aucun point d’écoute ne s’ouvre. Les routes ne répondent alors qu’aux appelants du même
  processus (`httpDispatchRef`). Une installation v3, qui n’a pas de `config/services`, n’a aucun point d’écoute avant
  `enabled = true`.
- Le point d’écoute HTTP simple de `[redirect]` répond aux routes d’administration par un 301 vers https.

**Documentation**

Le serveur ne publie aucun document OpenAPI. Les routes des modules d’extension ne figurent dans aucune référence générée.

## Une route publique, ou un préfixe à vous {#a-public-route-or-a-prefix-of-your-own}

Un service ajoute des `HttpMount` au même point d’écoute. C’est un fichier ou un paquet npm qui exporte `service` (ou une
exportation par défaut), nommé dans `config/services`. Sa fabrique s’exécute une fois au démarrage.

`services/public_hello.ts` :

```ts
import type { ServiceFactory } from 'haraka'

export const service: ServiceFactory = () => ({
  name: 'public_hello',
  http: [
    {
      prefix: '/hello',
      auth: 'none',
      handle: async () => Response.json({ hello: 'world' }),
    },
    {
      prefix: '/api/v2/x',
      auth: 'operator',
      handle: async (request) => Response.json({ path: new URL(request.url).pathname }),
    },
  ],
})
```

`config/services` :

```text
./services/public_hello.ts
```

Une ligne qui commence par `./` est un fichier de l’installation. Tout autre nom est un paquet npm. L’exemple n’importe que
des types, que Node retire, donc le fichier n’a pas besoin de `haraka` dans son propre `node_modules`. Ajoutez `smtp` et
les autres services de l’installation au même fichier.

Règles des montages :

- `auth: 'operator'` : le serveur exige des informations d’identification d’exploitant, comme pour les routes d’administration. `none` et
  `user` : le serveur n’exige rien, et le montage vérifie ses appelants. Dans haraka-suite, `webAuthServiceRef` de
  `haraka-suite/auth` vérifie un témoin de session, un mot de passe d’application ou un jeton Bearer et nomme la personne.
- Le préfixe le plus long l’emporte, à la limite d’un segment du chemin : `/hello` sert `/hello/x` et non `/helloo`. À
  préfixes de même longueur, le premier montage l’emporte : l’API d’administration, le site statique, puis les services
  dans l’ordre de `config/services`. Une collision n’est pas signalée. Les préfixes utilisés comprennent `/api/v1`,
  `/webmail`, `/admin`, `/jmap`, `/dav`, `/mcp`, `/book`, `/lists`, `/autodiscover`, `/mobileconfig` et `/.well-known/`.
- `exact: true` ne répond qu’au chemin du préfixe. `hosts` limite le montage à des noms d’hôte. `plain: true` le sert aussi
  sur le point d’écoute HTTP simple de `[redirect]`. `upgrade` gère les mises à niveau WebSocket.
- Un corps est limité à 1 Mio, sauf si le montage définit `maxBodyBytes`.
- `handle(request, signal, client)` reçoit toutes les méthodes. Un montage répond lui-même à sa requête préliminaire CORS
  et définit ses propres en-têtes. `client` a `ip` et `secure`.
- La liste des montages est fixée au démarrage. Un changement de `config/services` demande un redémarrage.
- Les métriques et les journaux sont ceux des routes d’administration, avec le préfixe du montage comme étiquette `mount`.
- La fabrique peut aussi renvoyer `provides`, `start`, `drain` et `health`. Une vérification `health` en échec fait échouer
  `readyz`.

## Ce qui est impossible {#what-is-not-possible}

- Une route publique ou propre à une personne par `adminRoutesExtensionPoint`. Utilisez un service.
- Savoir quel exploitant a appelé une route d’administration, ou écrire la ligne de vérification du serveur.
- Une route d’administration hors de `/api/v1`, une seconde version de l’API, ou CORS sur une route d’administration.
- Remplacer ou envelopper une route du noyau ou de haraka-suite. Il n’y a ni intergiciel, ni crochet, ni substitution : la
  première route ou le préfixe le plus long l’emporte.
- Un corps de plus de 1 Mio sur une route d’administration.
- Retirer une route, ou ajouter les routes d’un module d’extension, sans redémarrage.
- Des routes d’un module d’extension v3. Le crochet `init_http` ne s’exécute jamais, `server.http` n’est pas défini et
  express n’est pas disponible. Portez les routes dans un module d’extension natif
  ([parité des modules d’extension v3](../../reference/v3-plugin-parity.md)).
- Étendre JMAP, la messagerie Web, DAV, IMAP ou l’API de l’annuaire. Ils n’ont aucun point d’extension. Outils MCP : la
  source contient `mcpServiceFactory({ tools })`, et `haraka-suite` ne l’exporte pas.
- Une description OpenAPI des routes des modules d’extension.
