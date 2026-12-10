# Message index vs Dovecot (08 §8)

`conformance/imap/index-diff/run.ts` delivers a corpus to Dovecot 2.4 over LMTP, fetches each message's
`RFC822.SIZE ENVELOPE BODYSTRUCTURE BODY.PEEK[]`, indexes Dovecot's own `BODY[]` bytes with `@haraka/message-index`,
then fetches `BODY[s]`, `BODY[s.MIME]`, `BODY[s.HEADER]`, `BODY[s.TEXT]`, `BODY[HEADER]` and `BODY[TEXT]` for every
section our tree has and compares them with `sectionRange` slices of the same bytes.

- ENVELOPE and BODYSTRUCTURE are compared as IMAP values (`serialise.ts` writes ours, `parseValues` reads both), so
  quoted-vs-literal string form is not compared: that choice belongs to the encoder (RFC 9051 §4.3 allows either).
  Dovecot sends a literal for some plain values (an unfolded subject); ours is quoted.
- `BODY[...]` contents are compared byte for byte.
- The index reads the bytes Dovecot stores (Dovecot adds `Return-Path`); delivered and stored bytes are not compared.
- Dovecot runs only as a container (`haraka-v4-t2imap-index`, 127.0.0.1:32143/32024), removed after a run.

## Corpus

- imaptest's `src/tests/*.mbox` (MIT, inputs only; 175 messages) and `conformance/dovecot/corpus.ts` edge cases;
- `nasty.ts`: seeded generated MIME — nested multiparts up to depth 4, boundaries that prefix each other, need quotes or
  carry padding/junk, missing boundary parameters and close delimiters, digests, message/rfc822 and message/global with
  and without encodings, 64 KiB+ lines, bare LF, QP/base64 junk, RFC 2231 and 2047 parameters, duplicate and junk
  headers, invalid Content-Types, a pool of broken address headers, raw Latin-1 and UTF-8 headers, and messages cut
  at a random byte.

## Result

| Corpus | Messages | Sections compared | Unexplained |
| --- | --- | --- | --- |
| imaptest mboxes + edge cases + 300 generated (seed 1) | 480 | 2952 | 0 |
| 1500 generated (seed 2) + edge cases | 1505 | 11794 | 0 |
| 3000 generated (seed 3) + edge cases | 3005 | 22022 | 0 |

Every remaining difference falls in one of the documented classes below (`EXPLANATIONS` in `run.ts`). The 175
imaptest messages and the edge cases have no difference at all.

## Documented differences

1. **message/global is `body-type-msg`.** Dovecot returns `message/global` as a basic body (no envelope, body or
   lines). RFC 9051 §9 lists `"GLOBAL"` in `media-message` and `body-type-basic` says the MESSAGE subtype "MUST NOT be
   RFC822 or GLOBAL", so we return envelope, body structure and lines, as for message/rfc822.
2. **message/global sections nest.** Following from 1, `BODY[n.1]`, `BODY[n.HEADER]`, `BODY[n.TEXT]` of a
   message/global part address the encapsulated message (RFC 9051 §6.4.5: "A part of type MESSAGE/RFC822 or
   MESSAGE/GLOBAL also has nested part numbers"). Dovecot treats the part as a leaf.
3. **8-bit header text that is not UTF-8.** Dovecot returns raw header octets. We read each field as UTF-8 where the
   octets form valid UTF-8 and every other octet as its Latin-1 character, then send UTF-8. Raw Latin-1 octets are not
   valid in a UTF-8 IMAP string (RFC 9051 §4.3 with UTF8=ACCEPT, RFC 6532 §3.2), and a client cannot tell what they
   were; valid UTF-8 headers are byte-identical.

## Dovecot behaviour the index matches (black-box observations)

- `lines` is the number of LFs in the part body; sizes are octets as stored.
- The line break before a boundary belongs to the boundary. It leaves the header or body of the deepest part holding
  it. Enclosing parts lose it too only when it was that part's body text: after a close delimiter, or when the inner
  part is header-only or has an empty body, the enclosing message/multipart keeps it (`BODY[n]` includes it).
- Boundaries match as prefixes of a line (`--b`, `--b  `, `--bjunk`); when several open boundaries match, the longest
  wins. The close delimiter ends the multipart; later lines are epilogue.
- A multipart without a boundary parameter, or without any boundary line, gets one empty `text/plain` part.
- message/rfc822 is parsed whatever its Content-Transfer-Encoding; message types are written lower-cased, every other
  type, subtype and parameter name keeps its written case.
- Content-Type: first field wins; no Content-Type gives `text/plain` (`message/rfc822` in a digest); `charset us-ascii`
  is appended to any `text/*` without a charset; `type` alone gives an empty subtype, `type/` gives `"" ""` without
  parameters, a bare `multipart` gives `application/octet-stream`. A parameter without `=value` is skipped with the text
  up to the next `;` after it; an unterminated quoted value ends the list.
- RFC 2231 continuations and charsets are decoded to UTF-8 under the base name; a value that does not decode in its
  charset stays as written (`%C3`).
- A message header (top level or encapsulated) without MIME-Version and Content-Type has no Content-* fields.
- ENVELOPE: the last Date/Subject/Message-ID/In-Reply-To counts, address fields are joined; values are unfolded with
  leading whitespace of the first line removed; the subject's whitespace runs become one space and trailing whitespace
  goes; an empty Sender/Reply-To is From.
- Addresses: Dovecot's placeholders `MISSING_MAILBOX`, `MISSING_DOMAIN`, `SYNTAX_ERROR`, `INVALID_ROUTE`; parsing
  stops at the first syntax error; a lone atom is a mailbox, a phrase or lone quoted string is a name; a comment names
  an addr-spec without a phrase; an unterminated quote or comment yields one empty address.

## Re-run

```sh
docker pull dovecot/dovecot:latest
node --input-type=module -e "import { fetchTests } from './conformance/imaptest/run.ts'; await fetchTests('conformance/work/imaptest-src')"
node conformance/imap/index-diff/run.ts --start-dovecot --tests conformance/work/imaptest-src/src/tests --generated 300 --seed 1
node conformance/imap/index-diff/run.ts --start-dovecot --generated 3000 --seed 3 --report conformance/work/index-diff-s3.json
```

Each run needs an unused `--user` (the default is time-based). `--port imap,lmtp` points at a running Dovecot instead
of `--start-dovecot`. The JSON report lists every difference with its reason. The Dovecot answers for the hand-made
cases are recorded in `packages/storage/message-index/test/fixtures/dovecot-fetch.json` and checked by
`packages/storage/message-index/test/dovecot.test.ts` without Docker.
