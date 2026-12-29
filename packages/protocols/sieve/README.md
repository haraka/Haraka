# @haraka/sieve

The Sieve language (RFC 5228 and extensions): a sans-IO parser, compiler and interpreter, and the messages a script
sends (vacation replies, notifications). It needs nothing from haraka. haraka-suite runs it at delivery: the runner,
script storage, forwarding, IMAP Sieve and the JMAP Sieve methods are its `sieve` module.

## What it does

- Lexer and generic parser per RFC 5228 §8 (quoted strings, `text:` blocks, comments, K/M/G numbers), then a
  table-driven compile that checks every command and test against its extension. Errors carry line and column;
  `compile()` never throws.
- Interpreter: implicit keep, stop, if/elsif/else, match variables, flags, editheader on a run-local header copy,
  include with loop and depth detection, the action conflict rules; a runtime error falls back to implicit keep.
- Extensions: fileinto, reject, ereject, envelope, encoded-character, imap4flags, variables, relational, body,
  vacation, vacation-seconds, copy, mailbox, mboxmetadata, servermetadata, special-use, date, index, editheader,
  include, duplicate, spamtest, spamtestplus, virustest, regex (draft), subaddress, enotify (mailto + pluggable
  `NotifyMethodHandler`), extlists (incl. `redirect :list`), redirect-dsn (`:notify`, `:ret`), ihave, environment,
  foreverypart, mime, replace, enclose, extracttext, imapsieve, and the comparators `i;octet`, `i;ascii-casemap`,
  `i;ascii-numeric`, `i;unicode-casemap`.
- Subaddress (RFC 5233): `:user` and `:detail` of the envelope recipient are `SieveEnvelope.toSubaddress` when the
  caller passes the split its address resolution made; other addresses split at the first of their domain's
  `separators`, `+` when the caller names none.
- Domain names (RFC 5228 §5.1): `address` and `envelope` with `:domain` or `:all` match a domain in every spelling the
  caller's `addressSpellings` gives (an IDN's A-label and U-label); the sans-IO core knows no IDNA tables.
- Limits on script bytes, nesting, tokens, steps, redirects, actions, include depth, variable/string length, and the
  bytes an edit adds (`maxEditedBytes`); `:regex` and `:matches` run on RE2 (`re2js`) in linear time.
- Large messages: the runner reads a message up to `maxInMemory` (1 MiB; the server passes
  `deliver.ini max_in_memory`) whole and a larger one through `SieveInput.body()`, keeping only its header block. A body
  value over `RunLimits.maxBodyValue` (1 MiB) is decoded in windows: `:contains` searches all of it; `:is`, `:matches`,
  `:regex`, `:value` and the HTML-to-text conversion see its first `maxBodyValue` characters. Edits come back as
  `EditedMessage` (`size`, `open()`), streamed from the original.

## Public API

- Language: `tokenize`, `parseScript`, `compile`, `run`, `matchOne`, `compare`, `SieveMessage`, `EXTENSIONS`,
  `validScriptName`, `DEFAULT_PARSE_LIMITS`, `DEFAULT_COMPILE_LIMITS`, `DEFAULT_RUN_LIMITS`, `SieveSyntaxError`,
  `SieveRuntimeError`; types `SieveEnvironment` (the seams: duplicate, mailbox checks, metadata, include, spam/virus,
  lists, `listValues`, `notifyMethods`, environment, `separators`, `addressSpellings`), `SieveResult`, `NotifyMethodHandler`, `NotifyContext`.
- Static checks: `sendingCommands(script)` (every `redirect`, `vacation`, mailto `notify`, `reject` and `ereject`, in
  every branch, with its position) and `includedScripts(script)`; `haraka-suite/mcp` refuses such scripts without
  `mail:send`.
- Messages: `vacationReply`, `vacationRefusal`, `vacationTrackingId`, `notifyMessage`, `notifyRefusal`; for a
  runner: `lookupNotifyMethod`, `notifyScheme`, `fieldValue`.

## Configuration

None of its own.

## Standards

RFC 5228, 5229 (variables), 5230 (vacation), 5231 (relational), 5232 (imap4flags), 5233 (subaddress), 5173 (body),
5183 (environment), 5235 (spamtest, virustest), 5260 (date, index), 5293 (editheader), 5429 (reject, ereject), 5435
and 5436 (enotify, mailto), 5463 (ihave), 5490 (mailbox, mboxmetadata, servermetadata), 5703 (mime, foreverypart,
replace, enclose, extracttext), 5804 (response codes), 6009 §4 (redirect-dsn), 6131 (vacation-seconds), 6134
(extlists, `redirect :list`), 6609 (include), 6785 (imapsieve), 7352 (duplicate), 8579 (special-use), 9661 (JMAP
Sieve), 4790 and 5051 (comparators), 3894 (copy), 3834 (vacation responses), draft-ietf-sieve-regex-01.

## Depends on / used by

- Depends on: `@haraka/message-index` (MIME, addresses, casemaps), `@haraka/smtp` (line safety), `re2js`.
- Used by: haraka-suite (delivery, ManageSieve, JMAP, MCP, the webmail's rules).

## Tests

```sh
node --test 'packages/protocols/sieve/test/**/*.test.ts'
```

`golden.test.ts` runs the cases in `conformance/sieve/golden.ts`, written from the RFC examples; `fuzz.test.ts` checks
that compile and run never throw and that the step budget holds. haraka-suite's `test/sieve/` runs scripts end to end
through its delivery runner.

## Limits and gaps

- External list back ends (`extlists` `list`/`validList`/`listValues`) and non-`mailto` `enotify` transports
  (`notifyMethods`) are pluggable seams; only `mailto:` ships as a built-in notification transport.
- RFC 6009 §5 (`redirect-deliverby`) is not implemented.
