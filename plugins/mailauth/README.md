# @haraka/mailauth

Inbound mail authentication as native checks: SPF, DKIM, ARC and DMARC (RFC 9989), the Authentication-Results header,
and Junk filing from the findings. The plugins ship with the server (`builtinPlugins` in `haraka`) and run in the SMTP
session when `config/plugins` names them; verification uses the `mailauth` library (MIT) over the server's DNS
service.

## What it does

- `spf` check (phase `mail`): SPF on MAIL FROM, or on HELO for the null sender. Findings `mfrom`, `domain`. No verdict
  by default; an operator can add `mfrom=fail = reject 550 5.7.23` under `spf.ini [policy]`.
- `dkim` check (`data_post`): verifies every signature (RSA, Ed25519). Findings `result` (pass when any passes),
  `pass`, `fail` (signing domains), `signatures`.
- `arc` check (`data_post`): ARC chain verification of arriving mail. Findings `result`, `instance`.
- ARC sealing of what the server forwards (`createArcSealer`, `arc.ini [seal]`, the port of `haraka-plugin-arc`): the
  delivery step seals every alias, list and Sieve `redirect` copy before it is queued, as `d=<domain>` with that
  domain's first DKIM key (`dkim_sign.ini keys_dir`, else a `dkimKeyStoreRef` service). mailauth verifies the message
  as it goes out (SPF for the arrival IP and the envelope sender before SRS, DKIM, DMARC, the existing chain) and
  builds the set; the next receiver can still see the sender's results when SPF or DKIM fails at its end. A message
  that cannot be sealed (no key, DNS timeout, a chain whose newest seal says `cv=fail`) goes on unsealed and is logged.
- `dmarc` check (`data_post`): RFC 9989 with the DNS Tree Walk (`sp=`, `np=`, `t=y`, relaxed alignment through
  Organizational Domains). Findings `result`, `policy`, `domain`, `from`, `disposition`. Defaults:
  `disposition=reject` → 550 5.7.1, `result=temperror` → 451 4.7.5.
- `auth_results` policy (`data_post`): writes one Authentication-Results field (and Received-SPF) and removes fields
  that already carry our authserv-id.
- Relaying and authenticated sessions (submission, a relay ACL) get none of the checks and neither header: `[skip]` in
  each ini file, `relaying` and `auth` true by default. SPF, DKIM and DMARC on a user's submission only report the
  user's home IP and their unsigned MUA, and a `dmarc=fail` would file their outgoing mail in Junk.
- A private client IP (RFC 1918, loopback, link-local) gets no SPF check, as in v3: an internal host is in no SPF
  record. DMARC judges its mail on DKIM alone.
- `junk` policy: rules over findings (default: DMARC `quarantine`, Rspamd `add_header`/`rewrite_subject`) mark the
  transaction (`junkNote` of `haraka/queue`); haraka-suite's `junk_classify` (`haraka-suite/deliver`) files each local copy
  in the Junk mailbox.

## Public API

- Checks and policies: `spfCheck`, `dkimCheck`, `arcCheck`, `dmarcCheck`, `authResultsPolicy`, `junkPolicy`.
- `verifySpf`, `verifyDkim`, `verifyArc`, `verifyDmarc`, `verificationsOf` (results shared per transaction so DMARC
  reuses SPF and DKIM), `mailauthResolver(dns, signal)`.
- Sealing: `createArcSealer({ domain, keys, dns, me, log, timeoutMs? })` → `ArcSealer`, a function of the forwarded
  queue item and its outgoing body that returns the ARC header block or null. `sealer.changed({ item, received })`
  runs the checks once on the message as it arrived and returns a sealer of each changed copy (mailing lists).
- `dmarcPolicy(domain, dns)` → `none` | `quarantine` | `reject` | null: the DMARC policy for a From domain
  (`sp` for a subdomain under its Organizational Domain's record); a DNS failure throws.
- Config shapes: `authConfigShape`, `authResultsConfigShape`, `junkConfigShape`, `arcSealShape` (`arcSealConfig`).

## Configuration

| File | Keys (defaults) |
| --- | --- |
| `spf.ini`, `dkim.ini`, `arc.ini`, `dmarc.ini` | `[main] strict` (false), `min_bits` (1024), `me` (host name); `[skip] relaying`, `auth` (true: skip the check for a relaying or authenticated session); `[policy]` `finding=value` rules |
| `arc.ini [seal]` | `enabled` (true), `domain` (unset: nothing is sealed), `authserv_id` (`config/me`), `timeout` (`20s`). Read by the server's `deliver` service, which seals its forwards |
| `auth_results.ini` | `[main] authserv_id` (host name), `received_spf` (true); `[skip] relaying`, `auth` (true: neither field is added) |
| `junk.ini` | `[main] rules` (`dmarc.disposition=quarantine,rspamd.action=add_header,rspamd.action=rewrite_subject`), `mailbox` (`Junk`) |

Enable with `config/plugins` lines `spf`, `dkim`, `arc`, `dmarc`, `auth_results`, `junk` (and `junk_classify` with
haraka-suite).

## Standards

RFC 7208 (SPF), 6376 (DKIM), 8463 (Ed25519), 8301 (key sizes), 8617 (ARC: the check verifies, the sealer seals
what the server forwards), 9989 (DMARC), 8601 (Authentication-Results).

The sealer is a native port of [haraka-plugin-arc](https://github.com/baudehlo/haraka-plugin-arc) (MIT, Matt
Sergeant), whose logic it keeps: mailauth's `authenticate` with `seal`, a header block on top of the message, no
verdict ever. The plugin itself runs at a v3 session's `data_post`, where v4's delivery-time forwards (alias, list,
Sieve `redirect`) are not known yet.

## Depends on / used by

- Depends on: `haraka/core`, `@haraka/config/schema`, `@haraka/smtp`, `haraka/queue`; `mailauth` (MIT).
- Used by: `haraka` (built-in plugins).

## Tests

```sh
node --test 'plugins/mailauth/test/**/*.test.ts'
node conformance/mailauth/blackbox.ts   # Rspamd, Redis and ClamAV containers (Docker)
```

Test messages are signed with `haraka/outbound`'s DKIM signer; DNS comes from fixtures, including SERVFAIL.
`seal.test.ts` seals with the sealer and verifies each set with mailauth's `authenticate` (second hop, `cv=fail`,
timeout, no key, Ed25519); `packages/kernel/haraka/test/arc-seal.test.ts` sends through the real server.

## Limits and gaps

- ARC seals only what delivery forwards (aliases, lists, Sieve `redirect`); a relaying session (submission,
  `queue/smtp_forward`) is not sealed, and a name's domain is not checked against the sealing domain.
- No DMARC aggregate or failure reports.
