# @haraka/mcp

The Model Context Protocol server: AI assistants read and organise a user's mail, calendars, contacts
and Sieve filters, and operators run the server, through MCP tools. The `mcp` service (`config/services` line
`@haraka/mcp`) mounts Streamable HTTP at `/mcp` on the shared listener.

## What it does

- Streamable HTTP at `/mcp`, dual-era: MCP 2026-07-28 (stateless: per-request `_meta`, `server/discover`, mirrored
  `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` headers checked against the body, Multi Round-Trip Requests) and the
  `initialize`-based revisions 2025-11-25, 2025-06-18 and 2025-03-26, served statelessly (no session ids). POST only;
  Origin checked; JSON responses.
- OAuth 2.1 resource server: 401 with `WWW-Authenticate: Bearer resource_metadata=…, scope=…`; RFC 9728 metadata at
  `/.well-known/oauth-protected-resource` and `…/mcp`; tokens from `@haraka/auth`'s authorization server, bound to
  the `/mcp` resource (RFC 8707); a tool outside the token's scopes answers 403 `insufficient_scope` naming the scope.
- User tools over the in-process JMAP method layer (`JmapServer.call`), so JMAP's access checks, quotas, state and
  push apply:

  | Scope | Tools |
  | --- | --- |
  | `mail:read` | `mail_list_accounts`, `mail_search`, `mail_get_email`, `mail_get_thread`, `mail_list_mailboxes` |
  | `mail:write` | `mail_save_draft`, `mail_update` (move, archive, read, flag), `mail_trash` |
  | `mail:send` | `mail_send` (a draft or new content; asks the user to confirm recipients and subject by elicitation when the client supports it) |
  | `calendar:read` | `calendar_list_calendars`, `calendar_list_events` (recurrences expanded), `calendar_free_busy` |
  | `calendar:write` | `calendar_create_event`, `calendar_update_event`, `calendar_delete_event` |
  | `contacts:read` / `contacts:write` | `contacts_search` / `contacts_create`, `contacts_update` |
  | `filters:write` | `filters_get`, `filters_update` (validated, then activated; a script that can send mail (`redirect`, `vacation`, mailto `notify`, `reject`, `ereject`, also in included personal scripts) also needs `mail:send`) |

  `x:write` implies `x:read`. `mail:send` is separate and unticked on the consent page.
- Sharing: the mail, calendar and contacts tools take an optional `account` (an id from
  `mail_list_accounts`: the user's own account and the shared or delegated ones in its JMAP session); JMAP's sharing
  views decide what the user sees and may do there. `mail_save_draft`/`mail_send` accept any `from`: sending as
  another account's address needs `mail:send` and a send right for it (`forbiddenFrom` otherwise).
- Operator tools (`admin` scope, granted only to principals with the operator role) over the admin HTTP API, so the
  API's own role checks and audit lines apply: `queue_stats`, `queue_list`, `queue_inspect`, `queue_retry`,
  `queue_discard`, `server_health` (readiness and key counters), `dns_doctor`, `account_list`, `account_create`,
  `account_disable`, `account_app_password`, `delivery_results` (by queue or transaction id). In process they run
  through `httpDispatchRef` with a bearer session of the caller, created and revoked per call.
- `haraka mcp`: the operator tools over stdio (newline-delimited JSON-RPC) against the running server; credentials
  from the environment (`HARAKA_TOKEN`, or `HARAKA_USER` and `HARAKA_PASSWORD` of an operator; `HARAKA_URL`
  overrides the http.ini address, which is https with http.ini `tls=true`, as the other CLI commands reach it). Audit
  lines go to stderr.
- Safety: truthful tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`); mail,
  event and contact content is returned with `contentTrust: "untrusted"` in `structuredContent` and wrapped in
  `<untrusted-data>` in the text; no tool reads mail content and sends; per-token rate limit; one audit line per call
  (`mcp call tool=… scope=… account=… client=… outcome=… ms=…`, under a `mcp-<hex>` connection id).
- Users and operators disconnect clients through `@haraka/auth`'s grants API (`/api/v1/me/oauth/grants`).

## Public API

- Service: `service` / `mcpService`, `mcpServiceFactory({ tools? })`. Uses `oauthServiceRef` (registers the `/mcp`
  resource at start), `jmapServerRef`, `httpDispatchRef` and `webAuthServiceRef`. HTTP mounts (`auth: none`; the mount checks tokens): `/mcp`,
  `/.well-known/oauth-protected-resource`. Health: `mcp`.
- `createMcpServer(options)` → `McpServer` (`handle(message, caller)`, `toolsFor(caller)`): the transport-free core.
- `createMcpHttp(options)` → `McpHttp` (`handle`, `metadata`), `decodeHeaderValue`, `MCP_PATH`,
  `RESOURCE_METADATA_PATH`.
- Tools: `mailTools(jmap, { confirmSend })`, `calendarTools`, `contactTools`, `filterTools`, `operatorTools(admin)`
  (`AdminFetch`), `summariseMetrics`; `runMcpStdio(options)`; `Tool`, `ToolContext`,
  `ToolResult`, `ToolError`, `complete`, `untrusted`, `SCOPES`, `expandScopes`, `allowScope`.
- Protocol: `MODERN_VERSIONS`, `LEGACY_VERSIONS`, `SUPPORTED_VERSIONS`, `ErrorCode`, `McpError`, `ScopeError`,
  `RateLimitError`, `parseMessage`; `validate` (the JSON Schema subset tool inputs use).
- `mcpConfigShape`, `McpConfig`, `VERSION`.

## Configuration

`mcp.ini` (restart to apply):

| Section | Keys (defaults) |
| --- | --- |
| `[main]` | `enabled` (false; quickstart and the suite set true), `public_url` (the resource for a Host that is not one of the server's names; empty = each request's origin), `scopes` (all), `default_scopes` (`mail:read,mail:write,calendar:read,contacts:read`), `origins` (browser origins allowed besides the server's own), `state_secret` (empty = a new key per start) |
| `[limits]` | `calls_per_minute` (60, per token; 0 = off), `max_results` (50), `max_body_chars` (20000), `max_request` (1MB) |
| `[send]` | `confirm` (true) |

OAuth settings (issuer, token lifetimes, registration) are in `auth.ini [oauth]`.

## Standards

MCP 2026-07-28 and 2025-11-25 (Streamable HTTP, tools, elicitation, Multi Round-Trip Requests, authorization),
JSON-RPC 2.0, RFC 9728, 6750, 8707; JMAP RFC 8620, 8621, 9404, 9610, 9661, draft-ietf-jmap-calendars.

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/auth`, `@haraka/jmap`, `@haraka/sieve` (the send check),
  `haraka` (service types), `@haraka/email-address`.
  Dev: `@modelcontextprotocol/sdk` (MIT), the reference client in the protocol tests.
- Used by: `haraka` (composed from `config/services`).

## Tests

```sh
node --test 'packages/protocols/mcp/test/**/*.test.ts'
```

`server.test.ts` boots `createServer` with auth, the store, JMAP and MCP and drives it with the official SDK client:
discovery, the OAuth code flow with PKCE, tools per scope, refusals, audit lines, 2026-07-28 requests and send
confirmation. `operator.test.ts` runs the operator tools over `/mcp` (with onboard and an FS queue) and `haraka mcp`
over stdio.

## Limits and gaps

- No `subscriptions/listen`, resources or prompts; tools only.
- Legacy-era clients (2025-xx) get no send confirmation: Haraka does not send server-to-client requests on SSE
  streams; `mail:send` and the tool annotations are the guard there.
- Rate limits and redeemed confirmation state live in process memory (per server process). A process holds at most
  10,000 confirmations redeemed in the last 10 minutes; past that, a confirmation gets 429 until the oldest expires.

Details: [docs/guide/ai-assistants.md](../../../docs/guide/ai-assistants.md),
[docs/reference/mcp-threat-model.md](../../../docs/reference/mcp-threat-model.md).
