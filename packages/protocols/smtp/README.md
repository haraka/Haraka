# @haraka/smtp

The sans-IO SMTP and LMTP engines (server and client), the ESMTP extension registry and the SMTP hook map. The server
process runs the server engine for every SMTP/LMTP listener; `haraka/outbound` and the deliver step run the client
engine. Sockets come from `haraka/wire`.

## What it does

- Server engine (`createServerEngine`): parses one command at a time and holds pipelined commands in its buffer;
  emits `command`, `data`, `auth-response`, `protocol-error` and `closed` events; takes replies, the banner, LMTP
  per-recipient replies, and `pause-reading`/`resume-reading` (the session's spool is behind: the driver stops
  reading the socket).
- Extensions: PIPELINING (RFC 2920 group check, early-talker detection; DATA pipelined behind RCPTs that all
  failed gets 554, BDAT 503 with its chunk discarded, both `no-valid-recipients`), SIZE, 8BITMIME, BINARYMIME, SMTPUTF8,
  ENHANCEDSTATUSCODES (codes on every 2xx/4xx/5xx reply but the HELO/EHLO one, with or without EHLO), STARTTLS, AUTH (334 continuations, 12288-octet lines, initial response redacted),
  DSN (ORCPT of the `utf-8` address type, RFC 6533), CHUNKING/BDAT, REQUIRETLS, LIMITS, DELIVERBY, MT-PRIORITY. Replies are ASCII (RFC 6531 §3.7.4): a domain becomes its A-label and another non-ASCII character `\x{HEX}`, except a 251 or 551 after MAIL with SMTPUTF8 and the answers to VRFY with SMTPUTF8. Parameters of extensions not offered get 555;
  a MAIL parameter named for an offered keyword without a rule (a v3 plugin's own capability) is accepted.
- DATA path: per-chunk dot-unstuffing, size limit (`message-too-large`), body passed on as subarrays of the input.
- Smuggling defences: a bare CR in a command → 500, a command ending in a bare LF too unless `normalise`; in DATA a CR
  run before LF is one line end (so `.<CR><CR><LF>` ends DATA, as in v3), other bare CR/LF `reject` (451 naming the character, and close) or
  `normalise` (to CRLF; the end marker must be a real CRLF.CRLF, and a line of only a dot beside a bare CR/LF gets 451
  and close); a NUL in DATA → 554 and close (BDAT may carry NUL); lines pipelined after end-of-DATA get 503 each
  (`pipelined-after-data`; 8192 bytes closes); plaintext pipelined after STARTTLS is discarded; a TLS ClientHello on a plaintext port gets 501 and a
  close.
- Client engine (`createClientEngine`): greeting, EHLO, pipelined MAIL/RCPT groups, DATA dot-stuffing (bare CR/LF
  becomes CRLF), BDAT framing, LMTP replies, SASL steps, STARTTLS, reuse via RSET.
- Client policy: `planTls` chooses the per-message TLS step and the TLS-RPT failure; `mailParams`/`rcptParams` send
  SIZE, 8BITMIME, SMTPUTF8, DSN and REQUIRETLS only where the peer offers them.
- The v3.4.2 reply matrix as data (`legacyReplyTable`, `legacyReply`), including its oddities (DENYSOFT 421/450/451,
  LOOP, pop-recipient, HOOK_NEXT), and the native `phaseDefaults`.
- HELO/EHLO/LHLO take a host name or address (`isHostOrAddress`), else 501; with `acceptInvalidHello` such a name
  (8-bit too) reaches the session marked `invalid`.
- XCLIENT attribute parsing (`parseXclient`, Postfix attributes, xtext); a NAME or HELO that is not a host name or
  address is dropped.

## Public API

- `createServerEngine(opts)`, `AUTH_LINE_MAX`, `POST_DATA_MAX`; types `SmtpServerOptions`,
  `SmtpServerEvent`, `SmtpServerInput`, `SmtpProtocolError`.
- `createClientEngine(opts)`, `REPLY_LINE_MAX`, `REPLY_BYTES_MAX`; types `SmtpClientEngine` (`pendingLmtpReplies`),
  `SmtpClientOptions`, `SmtpClientEvent`, `SmtpClientInput`.
- `planTls`, `mailParams`, `rcptParams`, `ClientTlsPolicy`, `TlsFailure`.
- `createExtensionRegistry`, `advertise`, and the extensions `pipelining`, `enhancedStatusCodes`, `chunking`,
  `binaryMime`, `eightBitMime`, `smtpUtf8`, `size(max)`, `starttls`, `auth(mechanisms)`, `dsn`, `requireTls`,
  `limits(values)`, `deliverBy(min)`, `mtPriority`.
- `parseCommand`, `parseParams`, `splitPath`, `redact`, `isHostOrAddress`; DSN helpers `mailDsn`, `recipientDsn`, `parseNotify`,
  `parseOrcpt`, `parseRet`, `parseEnvid`, `encodeXtext`, `decodeXtext`.
- `formatReply`, `decorate`, `legacyReplyTable`, `legacyReply`, `phaseDefaults`, `parseXclient`.
- `@haraka/smtp/protocol`, which imports nothing: the types `Reply`, `EnhancedStatus`, `EsmtpParams`, `RecipientDsn`,
  `TlsInfo`, the sans-IO engine contract (`Engine`, `EngineAction`, `TransportEvent`, `TimerName`) and the line-safety
  helpers `hasControl`, `assertLineSafe` (`UnsafeValueError`, code `UNSAFE_VALUE`). The main entry exports them too;
  haraka's core and wire re-export them.

## Configuration

None of its own. `haraka` builds `SmtpServerOptions` from `smtp.ini`.

## Standards

RFC 5321, 1870 (SIZE), 2034 (enhanced codes), 2920 (PIPELINING), 3030 (CHUNKING, BINARYMIME), 3207 (STARTTLS),
3461 (DSN parameters), 3463, 4954 (AUTH), 6152 (8BITMIME), 6531 (SMTPUTF8), 6710 (MT-PRIORITY), 8689 (REQUIRETLS),
8460 (TLS-RPT result types), 9422 (LIMITS), 2033 (LMTP), 2852 (DELIVERBY); Postfix XCLIENT.

## Depends on / used by

- Depends on: nothing (`haraka` only for its tests).
- Used by: `haraka` (the SMTP session, outbound, the hook map `SmtpHooks`), `haraka-suite` (LMTP), `@haraka/sieve`
  (line safety).

## Tests

```sh
node --test 'packages/protocols/smtp/test/**/*.test.ts'
SMTP_FUZZ_RUNS=100000 SMTP_SPLIT_RUNS=20000 node --test packages/protocols/smtp/test/property.test.ts
npm run conformance:smtp-diff   # differential against Haraka v3.4.2 (bench/v3)
npm run bench:smtp              # engine CPU against the 05 §8.3 budgets
```

The engine is on the 100% coverage list. `v3-ported.test.ts` holds the ported v3 tests; `property.test.ts` checks
chunk-split invariance and fuzzes the parser.

## Limits and gaps

- Every line that arrives after end-of-DATA before its reply is refused 503, including RFC 2920-legal RSET/MAIL/QUIT.
- Bare LF in commands is refused (v3 accepted it); nested MAIL gets 503; unknown MAIL/RCPT parameters get 555.
- `planTls` fails a `dane` policy with `dane-required`; TLSA matching is not here.
- XCLIENT attributes are parsed; applying them to the session is the server's job.
