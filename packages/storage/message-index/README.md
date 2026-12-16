# @haraka/message-index

The streaming MIME parser and the per-message index that IMAP, JMAP, search, Sieve and the SMTP DATA path read. It runs
wherever a message is stored or inspected: the deliver step and APPEND paths build the index, the store drivers keep
it, and the server process uses the lazy MIME tree for plugins.

## What it does

- Parses MIME in one streaming pass (`push`/`end`): header and body byte ranges into the stored bytes, IMAP section
  numbers, multipart, `message/rfc822` and `message/global` nesting, digest defaults; never buffers bodies.
- Builds the `MessageIndex`: size, header range, MIME tree, ENVELOPE, BODYSTRUCTURE, the JMAP bodyStructure with
  `textBody`/`htmlBody`/`attachments`, PREVIEW, charsets, `hasAttachment`, sort keys, thread keys and the text used
  for search.
- Decodes RFC 2047 words, RFC 2231 parameters, base64 and quoted-printable (with a `bad` flag), and text in its
  declared charset (unknown → UTF-8 with replacement; non-UTF-8 `us-ascii` → windows-1252). HTML is stripped for
  preview and search.
- Parses RFC 5322 address lists and dates the way Dovecot reads broken input.
- Resolves an IMAP `BODY[section]` spec to a byte range (`sectionRange`).
- Collations `i;unicode-casemap` and `i;ascii-casemap`, and the RFC 5256 base subject.
- Records parse problems (depth, part count, `header-limit`, `bad-encoding`) and marks the message `damaged`.
- Keeps header fields within a budget per message: 1 MiB, root first, and 1,000 fields per part, 10,000 per message.
  The root header is always kept whole (up to the 1 MiB of `maxHeaderBytes`). In other parts the `Content-*` fields
  the index reads (an embedded message also its ENVELOPE and thread fields) come first, each cut to 8 KiB
  (`KEPT_VALUE`); they count toward the budget and the caps, and past them draw on a reserve of the same size. Other
  fields fill what the caps leave (none once the 1 MiB is spent). The part structure (type, encoding, disposition,
  `charset`, `boundary`, `name`, `filename`) is read from the whole fields first, and a part that lost or cut any field
  gets `headersTruncated: true`. A cut or dropped field keeps only the first `charset`, `boundary`, `name` and
  `filename` parameter, and a repeated RFC 2231 section number counts once, the first. The flag stays in the index:
  JMAP `headers` and `header:*` are the kept fields, so a left-out field reads as absent there, and the email blob
  holds the full header.
- The lazy `MimeTree` (`messageIndexer.tree`) that backs the SMTP transaction's `MimeBody`.

## Public API

- `messageIndexer`: `builder(limits)` and `tree(read, size)`; `indexBuilder()`.
- `MESSAGE_INDEX_VERSION`, `DEFAULT_LIMITS` (depth 64, 5000 parts, 1 MiB header per part, the header budget above),
  `TEXT_LIMITS` (256 KiB decoded text per part, 1 MiB per message).
- `sectionRange`, `parseAddresses` (with `MISSING_MAILBOX`, `MISSING_DOMAIN`, `SYNTAX_ERROR`), `baseSubject`,
  `casemap`, `asciiCasemap`, `decodeWords`, `parseDate`, `dateZone` (the zone a Date header was written in),
  `messageIds`, `htmlToText` (HTML to search/preview text in one forward scan).
- Types: `MessageIndex`, `MimePart`, `Envelope`, `BodyStructure`, `SortKeys`, `ThreadKeys`, `IndexedText`,
  `MimeParseProblem`, `MimeTree`, `BlobId` (also from `@haraka/message-index/ids`, which imports nothing; haraka's core
  re-exports it). haraka's `MimeBody` and `MimeNeeds` extend `MimeTree` onto the SMTP transaction body.

## Configuration

None.

## Standards

RFC 2045, 2046, 2047, 2183, 2231, 3282, 4790, 5051, 5256 (sort and thread keys), 5322, 5957, 6532, 8621 §4.1.4
(body parts and the textBody/htmlBody algorithm), 8970 (PREVIEW), 9051 (ENVELOPE, BODYSTRUCTURE, sections). Where an
RFC leaves it open, output matches Dovecot 2.4 (black-box).

## Depends on / used by

- Depends on: nothing.
- Used by: `haraka`, `store`, `store-sqlite`, `imap`, `jmap`, `deliver`, `sieve`, `plugin-bundled`; the search
  drivers take its `IndexedText` through `haraka-suite/store`.

## Tests

```sh
node --test 'packages/storage/message-index/test/**/*.test.ts'
node --test test/conformance/index-diff.test.ts   # diff against Dovecot (Docker)
```

On the 100% coverage list. `dovecot.test.ts` checks recorded Dovecot FETCH output
(`test/fixtures/dovecot-fetch.json`).

## Limits and gaps

- Text inside attached messages is not indexed for search.
- Every leaf is decoded during indexing to get the JMAP `size`.
- `casemap` uses JavaScript upper-casing plus the titlecase digraphs; it is not generated from UnicodeData.txt.

Details: [conformance/imap/index-diff/README.md](../../../conformance/imap/index-diff/README.md).
