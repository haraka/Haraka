# @haraka/external

Out-of-process plugins: a milter client, a Postfix policy-delegation client and an MTA Hooks client.
The plugins ship with the server (`externalPlugins` in `builtinPlugins`) and run in the SMTP session when
`config/plugins` names them:

```
milter
policy
mtahooks
```

## What it does

- `milter`: the Sendmail milter protocol v6, as Postfix speaks it. Option negotiation (v2–v6 milters, NO*/NR_* skips,
  SKIP), Postfix default macros or the milter's own lists, every stage from connect to end of message, ABORT on
  reset, QUIT on disconnect. Replies accept, continue, reject, tempfail, discard, replycode (multi-line, 421),
  connfail, progress, skip. Modifications: add/insert/change/delete header, add/delete recipient, change sender,
  quarantine, replace body. Milters run in file order; the first refusal wins.
- `policy`: the Postfix policy delegation attribute protocol at MAIL, RCPT or DATA, over pooled connections, with the
  access(5) actions.
- `mtahooks`: draft-degennaro-mta-hooks-02 at the inbound stages (connect, ehlo, mail, rcpt, data): discovery,
  registration and renewal, filters, property projection, JSON Patch responses validated against the granted paths,
  actions mapped to decisions, header, recipient and sender edits. Transports: HTTP(S) with a bearer token or client
  certificate, NDJSON over a unix socket, or a scanner Haraka runs itself under Node `--permission`.
- Sockets: `inet:host:port`, `inet:port@host`, `inet6:`, `unix:`/`local:`.

## Public API

- Plugins: `milterPlugin`, `policyPlugin`, `mtaHooksPlugin`, and `externalPlugins` (all three).
- `MilterConnection`, `milterProtocol` (packet codec, option negotiation, macros), `PolicyClient`,
  `closePolicyClients`, `applyPatch`, `PatchError`, `invalidPatch`, `unsentRead`.
- `parseSocket`, `connectSocket`, and the `external.ini` shape from `config.ts`.

## Configuration

All three read `config/external.ini`.

### Milter (`[milter.<name>]`)

```ini
[milter.rspamd]
; or inet:11332@127.0.0.1, inet6:…, unix:/run/rspamd/milter.sock
socket = inet:127.0.0.1:11332
stages = connect,ehlo,mail,rcpt,data
; connect, each command, and end of message (re-armed by progress)
timeout_ms = 10000
; or continue
on_error = tempfail
```

A failed milter (refused, timed out, broken) gets `on_error` for the rest of the session: `tempfail` answers 451 4.7.1
(421 at connect), `continue` skips it.

### Policy delegation (`[policy.<name>]`)

```ini
[policy.postgrey]
socket = unix:/run/postgrey.sock
; mail, rcpt or data
stage = rcpt
timeout_ms = 10000
; 451 4.3.5 Server configuration problem, or continue
on_error = tempfail
```

OK and DUNNO have no opinion; REJECT, DEFER, DEFER_IF_PERMIT, `NNN text`, HOLD, DISCARD, PREPEND, REDIRECT, BCC, WARN
and INFO are honoured.

### MTA Hooks (`[mtahooks.<label>]`)

draft-degennaro-mta-hooks-02 at the inbound stages. The label is the registration label scanners see in `decidedBy`.

```ini
[mtahooks.spam]
; or registration = https://…/v1/registrations
discovery = https://scanner.example/.well-known/mta-hooks
; or cert = / key = (client certificate); ca = private CA files
token = ${env:SCANNER_TOKEN}
stages = data
properties = /session,/envelope,/message,/rawMessage
grant[] = /action
grant[] = /response
grant[] = /message/headers
grant[] = /ext/org.example.spam max=4096
filter = {"authenticated": false}
; or tempfail
on_failure = continue
timeout_ms = 5000

[mtahooks.local]
; NDJSON lines carrying the draft's objects
socket = unix:/run/scanner.sock

[mtahooks.child]
; Haraka runs it under --permission, socket in HARAKA_MTAHOOKS_SOCKET (from Node 27 its only environment variable)
command = node /opt/scanner/index.js
allow_fs_read = /opt/scanner
restart = on-failure
```

A grant line is `path [values=a|b*] [max=N] [relax]`. Without `relax` a scanner can only make processing stricter.

## Standards

- Sendmail milter protocol v6 (Postfix MILTER_README behaviour).
- Postfix SMTPD_POLICY_README attribute protocol and access(5) actions.
- draft-degennaro-mta-hooks-02; RFC 6902 (JSON Patch), RFC 6901 (JSON Pointer).

## Depends on / used by

- Depends on: `@haraka/core`, `@haraka/config/schema`, `@haraka/smtp`, `@haraka/email-address`.
- Used by: `haraka` (built-in plugins).

## Tests

```sh
node --test 'plugins/external/test/**/*.test.ts'
node --test --test-name-pattern='external plugins' conformance/e2e/suite.test.ts
npm run conformance:milter                    # Rspamd's milter proxy in a container (Docker)
node conformance/external/policy-server.ts [port]   # a greylisting policy server
node conformance/external/reference-scanner.ts      # an MTA Hooks scanner (HTTP; NDJSON when run by Haraka)
```

## Limits and gaps

- MTA Hooks: no outbound stages (route, transmit, delivery, dsn), no CBOR, no network permission for spawned scanners,
  no body changes through `bodyValues`/`bodyStructure` (`rawMessage` works), no EHLO `capabilities`, one subscription
  per label. No third-party scanner was available to test against.
- The policy client does not support FILTER.
- OpenDKIM was not run (no maintained container image).
