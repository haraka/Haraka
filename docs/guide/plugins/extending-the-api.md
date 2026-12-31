# Extending the API

Add HTTP routes to a Haraka v4 server. A plugin adds routes for operators. A service adds routes of its own, public or
for signed-in users.

The server has one HTTP listener. The admin API (`/api/v1`), JMAP, the webmail, DAV and MCP share it. Plugins and
services add to the admin API and to the listener. The other APIs have no extension points.

## What you can add

| You want | Use | Who can call it |
| -------- | --- | --------------- |
| A route under `/api/v1` | A plugin that adds an `AdminRoute` through `adminRoutesExtensionPoint` | A caller with operator credentials |
| A public route, a route for signed-in users, or a prefix of your own | A service file in `config/services` that returns an `HttpMount` | `none`, `user` or `operator`, as the mount says |
| A metric or a log line | `env.services` and `env.log` in the plugin's `setup` | |

[What is not possible](#what-is-not-possible) lists the rest.

## A route for operators

The plugin `hello_api` adds `GET /api/v1/x/hello/:name` and `POST /api/v1/x/echo`. The greeting comes from its config
file. A counter shows in the metrics.

`plugins/hello_api.ts`:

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

`config/hello_api.ini`:

```ini
[main]
greeting = Hello
```

`config/plugins`:

```text
hello_api
```

- `extends: ['haraka']` is required. Without it, `setup` fails with `EXTENSION_POINT_DENIED` and the server does not
  start.
- `path` is relative to `/api/v1`. `:name` matches one path segment and arrives decoded in `params`.
- `handle(request, params)` takes a standard `Request` and returns a `Response`, or a promise of one.
- `scope` records who the route is for. It changes nothing: the server asks for operator credentials on every admin
  route.
- `env.onReload` runs after each successful reload of `config/hello_api.ini`.
- `metricsServiceRef` gives the server's metrics registry. The counter shows in `/api/v1/metrics` as
  `haraka_hello_api_calls_total`.

### Test it

`test/hello_api.test.ts`:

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

The test runs the real server in the process. `http: { main: { enabled: false } }` opens no listener, and `httpDispatchRef`
sends a request through the same routing and credential checks as a socket does. To test over a socket, set `http: { main: { port: 0 } }`,
call `server.listen()` and use `server.http.port`. Either way the token is `server.adminToken`.

`@haraka/testing` has no HTTP helper, and `createTestKernel` runs no server. Run the test with `node --test`.

### Call it

The token is `http.ini [admin] token`, or the file `data/admin.token` of the install ([Admin](../README.md#admin)). The
listener is `http.ini [main] host` and `port`, `127.0.0.1:8080` by default.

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

In haraka-suite, a person signed in to the admin UI with the `operator` role is accepted as well as the token. A signed-in
person without the role gets 403.

## Rules of admin routes

**Path**

- Routes live under `/api/v1`. A plugin cannot register under another prefix, so there is no `/api/v2`.
- `:name` matches one segment. There is no wildcard. The case counts. A trailing slash is ignored on the route and on
  the request. The query string is not part of the path: read `new URL(request.url).searchParams`.
- Every character outside `:name` is literal: `.` and `+` match themselves. The match runs on the path as sent, so a
  route with a character a URL encodes (space, `?`, `^`, `{`, `}`) is never reached.
- Pick your own first segment (`/x/…`, or the plugin's name). The core routes are `livez`, `readyz`, `metrics`,
  `explain`, `queue` and `outbound`. Services mount `directory`, `me`, `bans`, `accounts`, `oauth`, `lists`,
  `retention`, `onboard`, `todo`, `inject`, `store` and `suppression`.

**Methods**

- `GET`, `POST`, `PUT`, `PATCH` and `DELETE`. One path can have a route for each.
- A path with no route for the method answers 405 `{"error":"method not allowed"}`. This includes `HEAD` and `OPTIONS`. A
  path with no route answers 404 `{"error":"not found"}`.

**Collisions**

Nothing reports a collision. The request goes to the first match:

- Core routes come first, then plugin routes in setup order. A plugin route with the path and method of a core route or
  of an earlier plugin never runs.
- A mount with a longer prefix wins over the admin API. When a service mounts `/api/v1/directory`, a route at
  `/directory/x` never gets a request.

**Who may call**

- Every admin route needs operator credentials: `Authorization: Bearer <admin token>`, or an operator's web sign-in.
  Without them the answer is 401 (`WWW-Authenticate: Bearer`). No address is trusted, localhost included.
- A plugin cannot make an admin route public. The probes `livez`, `readyz` and `metrics` are the only paths without
  credentials, and they are fixed.
- `handle` receives no principal. The server's audit line and its `admin_actions_total` metric are not available to
  plugins: log and count in the plugin.

**Request and response**

- The body is limited to 1 MiB on every admin route. A larger one answers 413. A client that stops sending is dropped
  after `http.ini [main] body_idle_timeout`.
- Parse the body yourself. `request.json()` throws on invalid JSON: catch it and answer 400, as the example does. A
  handler that throws answers 500 `internal error` in plain text and logs the error.
- Any content type. The server adds `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` unless the response
  sets them.
- A `Response` with a `ReadableStream` body streams. `request.signal` aborts when the client goes away.
- There is no CORS. `OPTIONS` answers 405 and no `Access-Control-*` header is sent, so a page on another origin cannot
  call an admin route.

**Limits**

- There is no limit per route, no concurrency limit and no throttling of failed tokens. `http.ini [main]` limits the
  listener: `max_connections`, `max_connections_per_ip`, `request_timeout`, `headers_timeout` and `body_idle_timeout`.
- `rateLimiterServiceRef` exists, and the server provides no implementation.

**Metrics and logs**

- `haraka_http_requests_total` and `haraka_http_request_duration_seconds` count admin routes under the one label
  `mount="/api/v1"`.
- `http.ini [main] access_log = true` writes one line per request: method, path without the query, status and time.
- `env.log` lines have the scope `boot` and the plugin as origin.

**Reload and workers**

- A config reload keeps every route and calls `env.onReload`. A plugin added to or removed from `config/plugins` takes
  effect at the next restart. A route cannot be removed while the server runs.
- With smtp.ini `nodes` above 0, every worker loads the plugin and serves the route, so a request may reach any worker.
  Memory the handler keeps is per worker.

**Where it is served**

- On the shared listener (`http.ini [main] host`, `port`, `tls`). There is no separate admin listener.
- With `[main] enabled = false` no listener opens. The routes then answer only in-process callers
  (`httpDispatchRef`). A v3 install, which has no `config/services`, has no listener until `enabled = true`.
- The plain-HTTP listener of `[redirect]` answers admin routes with a 301 to https.

**Documentation**

The server publishes no OpenAPI document. Routes of plugins are in no generated reference.

## A public route, or a prefix of your own

A service adds `HttpMount`s to the same listener. It is a file or an npm package that exports `service` (or a default
export), named in `config/services`. Its factory runs once at start.

`services/public_hello.ts`:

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

`config/services`:

```text
./services/public_hello.ts
```

A line that starts with `./` is a file in the install. Any other name is an npm package. The example imports types
only, which Node strips, so the file needs no `haraka` in its own `node_modules`. Add `smtp` and the other services of
the install to the same file.

Rules of mounts:

- `auth: 'operator'`: the server asks for operator credentials, as for admin routes. `none` and `user`: the server
  asks for nothing, and the mount checks its callers. In haraka-suite, `webAuthServiceRef` from `haraka-suite/auth`
  verifies a session cookie, an app password or a Bearer token and names the person.
- The longest prefix wins, at a path-segment boundary: `/hello` serves `/hello/x` and not `/helloo`. Of equal prefixes
  the earlier mount wins: the admin API, the static site, then the services in `config/services` order. A collision
  is not reported. The prefixes in use include `/api/v1`, `/webmail`, `/admin`, `/jmap`, `/dav`, `/mcp`, `/book`,
  `/lists`, `/autodiscover`, `/mobileconfig` and `/.well-known/`.
- `exact: true` answers the prefix path only. `hosts` limits the mount to host names. `plain: true` also serves it on
  the plain-HTTP listener of `[redirect]`. `upgrade` handles WebSocket upgrades.
- A body is limited to 1 MiB unless the mount sets `maxBodyBytes`.
- `handle(request, signal, client)` gets every method. A mount answers its own CORS preflight and sets its own
  headers. `client` has `ip` and `secure`.
- The mount list is fixed at start. A `config/services` change needs a restart.
- Metrics and logs are those of admin routes, with the mount's prefix as the `mount` label.
- The factory may also return `provides`, `start`, `drain` and `health`. A failing `health` check makes `readyz` fail.

## What is not possible

- A public route or a per-user route through `adminRoutesExtensionPoint`. Use a service.
- Telling which operator called an admin route, or writing the server's audit line.
- An admin route outside `/api/v1`, a second version of the API, or CORS on an admin route.
- Replacing or wrapping a route of the core or of haraka-suite. There is no middleware, no hook and no override: the
  first route or the longest prefix wins.
- A body above 1 MiB on an admin route.
- Removing a route, or adding a plugin's routes, without a restart.
- Routes from a v3 plugin. The `init_http` hook never runs, `server.http` is not set, and express is not available. Port
  the routes to a native plugin ([v3 plugin parity](../../reference/v3-plugin-parity.md)).
- Extending JMAP, the webmail, DAV, IMAP or the directory API. They have no extension point. MCP tools: the source has
  `mcpServiceFactory({ tools })`, and `haraka-suite` does not export it.
- An OpenAPI description of plugin routes.
