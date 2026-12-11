# @haraka/sieve

The Sieve language (RFC 5228 and extensions) and everything that runs it: a sans-IO parser, compiler and interpreter,
the delivery runner for `haraka-suite/deliver`, script storage, vacation, SRS forwarding and the JMAP Sieve methods. The
runner executes in the server process inside the local delivery step; ManageSieve (`haraka-suite/managesieve`) and JMAP
(`haraka-suite/jmap`) edit scripts through the same script store.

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
- Limits on script bytes, nesting, tokens, steps, redirects, actions, include depth, variable/string length, and the
  bytes an edit adds (`maxEditedBytes`); `:regex` and `:matches` run on RE2 (`re2js`) in linear time.
- Large messages: the runner reads a message up to `maxInMemory` (1 MiB; the server passes
  `deliver.ini max_in_memory`) whole and a larger one through `SieveInput.body()`, keeping only its header block. A body
  value over `RunLimits.maxBodyValue` (1 MiB) is decoded in windows: `:contains` searches all of it; `:is`, `:matches`,
  `:regex`, `:value` and the HTML-to-text conversion see its first `maxBodyValue` characters. Edits come back as
  `EditedMessage` (`size`, `open()`), streamed from the original.
- Delivery (`createSieveRunner`): the account's active script (cached per worker when backed by `metadataScriptStore`,
  invalidated on `metadata` `ChangeBeacon`s; released by `close()`), vacation (RFC 5230 checks, `<>` sender,
  NOTIFY=NEVER, per handle and sender tracking), mailto and pluggable custom notifications (`notifyMethods`), duplicate
  tracking, the JMAP VacationResponse, a redirect loop guard, `redirect :list` (`listValues`), `redirect :notify`/`:ret`
  (downgraded on unverified senders by the backscatter rule), mailbox/server metadata (`getMetadata`, hiding
  `/private/vendor/haraka/*` internal secrets); spam and virus scores from the check findings. With `shared`,
  `mailboxexists` and `metadata` on another account's mailbox respect the script owner's ACLs (RFC 5490).
- Forwarding: redirects and vacation replies go to the outbound queue (`local` class for our own domains, `remote`
  otherwise), with SRS0/SRS1 rewriting of the sender (`haraka/queue`'s SRS) when an SRS secret is set. The
  sender of a message whose envelope sender was not verified gets an SRS address under a derived key (same format);
  `srsLookup` tells it apart, so the SMTP session can refuse bounces to it. A `seal` option
  (`ForwardSeal`, the server's ARC sealer from `@haraka/mailauth`) reads each forwarded body as it goes out and puts its
  header block on top; a sealer that fails leaves the forward as it was.
- Before acceptance: the runner's `refusal(script, input)` reports the script's `reject`/`ereject` without side
  effects (no vacation, notify or duplicate tracking); `SieveInput.autoReply: false` sends no vacation response (an
  unverified sender).
- Script storage in account METADATA under `/private/vendor/haraka/sieve`, with RFC 5804 response codes as error
  codes and quotas (scripts, bytes, name length).
- JMAP Sieve: `SieveScript/get`, `/set` (activate/deactivate on success), `/query`, `/validate`.

## Public API

- Language: `tokenize`, `parseScript`, `compile`, `run`, `matchOne`, `compare`, `SieveMessage`, `EXTENSIONS`,
  `validScriptName`, `DEFAULT_PARSE_LIMITS`, `DEFAULT_COMPILE_LIMITS`, `DEFAULT_RUN_LIMITS`, `SieveSyntaxError`,
  `SieveRuntimeError`; types `SieveEnvironment` (the seams: duplicate, mailbox checks, metadata, include, spam/virus,
  lists, `listValues`, `notifyMethods`, environment), `SieveResult`, `NotifyMethodHandler`, `NotifyContext`.
- Static checks: `sendingCommands(script)` (every `redirect`, `vacation`, mailto `notify`, `reject` and `ereject`, in
  every branch, with its position) and `includedScripts(script)`; `haraka-suite/mcp` refuses such scripts without
  `mail:send`.
- Storage: `sieveScriptStoreRef` (provided by `haraka-suite/managesieve`), `metadataScriptStore`, `ScriptStore`,
  `ScriptError`, `checkName`, `DEFAULT_SCRIPT_LIMITS` (256 KiB, 64 scripts, 512-byte names), `SIEVE_METADATA_ROOT`.
- Delivery: `createSieveRunner`, `sieveDeliverySeams({ services, me, log, srs?, runner? })` (the deliver step's
  `sieve` and `forward` seams from `storeServiceRef`, `queueStoreRef`, `directoryServiceRef`, the `seal` option and
  `sieveScriptStoreRef`), `defaultSpam`, `defaultVirus`, `JMAP_VACATION_ENTRY`, `metadataTrackingStore`.
- Messages: `vacationReply`, `vacationRefusal`, `notifyMessage`, `createQueueForward`, `createQueueSender`,
  `REDIRECT_HEADER`.
- IMAP Sieve (`createImapSieveRunner`, `DEFAULT_IMAPSIEVE_LIMITS`): RFC 6785 scripts resolved via
  `/shared/imapsieve/script` (admin/global only) and `/private/imapsieve/script` METADATA on IMAP `APPEND`, `COPY`,
  `MOVE`, `REPLACE`, and `STORE` events, exposing `imap.user`, `imap.email`, `imap.mailbox`, `imap.cause`, and
  `imap.changedflags`, capped at 10 MiB per message and 100 messages per event by default.
- JMAP: `sieveMethods`, `sieveCapabilities`, `JMAP_SIEVE_CAPABILITY`.

## Configuration

None of its own. The server's `deliver` service passes `deliver.ini [srs] secret` (SRS for redirects and forwards).

## Standards

RFC 5228, 5229 (variables), 5230 (vacation), 5231 (relational), 5232 (imap4flags), 5233 (subaddress), 5173 (body),
5183 (environment), 5235 (spamtest, virustest), 5260 (date, index), 5293 (editheader), 5429 (reject, ereject), 5435
and 5436 (enotify, mailto), 5463 (ihave), 5490 (mailbox, mboxmetadata, servermetadata), 5703 (mime, foreverypart,
replace, enclose, extracttext), 5804 (response codes), 6009 §4 (redirect-dsn), 6131 (vacation-seconds), 6134
(extlists, `redirect :list`), 6609 (include), 6785 (imapsieve), 7352 (duplicate), 8579 (special-use), 9661 (JMAP
Sieve), 4790 and 5051 (comparators), 3894 (copy), 3834 (vacation responses), draft-ietf-sieve-regex-01.

## Depends on / used by

- Depends on: `haraka/core`, `haraka-suite/store`, `haraka/queue`, `haraka-suite/deliver`, `@haraka/message-index`,
  `haraka-suite/auth`; `re2js` (MIT).
- Used by: haraka-suite (deliver service), `managesieve`, `jmap`.

## Tests

```sh
node --test 'packages/protocols/sieve/test/**/*.test.ts'
```

`golden.test.ts` runs the cases in `conformance/sieve/golden.ts`, written from the RFC examples; `fuzz.test.ts` checks
that compile and run never throw and that the step budget holds; `delivery.test.ts` runs end to end through
`createDeliverService`.

## Limits and gaps

- External list back ends (`extlists` `list`/`validList`/`listValues`) and non-`mailto` `enotify` transports
  (`notifyMethods`) are pluggable seams; only `mailto:` ships as a built-in notification transport.
- RFC 6009 §5 (`redirect-deliverby`) is not implemented.
