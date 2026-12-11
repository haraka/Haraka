# JMAP-TestSuite

Runs [Fastmail's JMAP-TestSuite](https://github.com/fastmail/JMAP-TestSuite) (Perl) as a black box against
`haraka-suite/jmap` on the in-memory store. The suite has no licence file: `run.ts` clones it into a scratch directory at
a pinned commit (`suiteCommit`) and never copies it into this repo. Its tests were read to triage failures; no
server source was read.

## Files

- `server.ts`: the JMAP server on the in-memory store, Basic and Bearer auth for every account, and an admin endpoint
  on a second port. `POST /accounts` (optional body `{"username": "..."}`) creates a fresh account and answers
  `{username, password, token, accountId}`. It prints `{"ready":true,"port":N,"adminPort":M,...}` when listening.
- `perl/JMAP/TestSuite/ServerAdapter/Haraka.pm`: our server adapter. `any_account` and `pristine_account` both create
  a fresh account per call, so files run in parallel. The tester takes `apiUrl`, `uploadUrl`, `downloadUrl` and
  `default_using` from the session. There is no `pool_account_pair`: the server has no shared accounts, so the four
  cross-account `/copy` files skip.
- `Dockerfile`: `perl:5` plus the suite's CPAN dependencies, built from the suite checkout's `cpanfile` as image
  `s-jmap-testsuite-perl`.
- `run.ts`: clones the suite (when missing), builds the image (when missing), starts `server.ts`, runs each `t/**/*.t`
  with `docker exec` in one `s-jmap-testsuite-*` container (8 at a time), parses the TAP (`tap.ts`), writes
  `results/<date>.json`, and gates on `expected-failures.json`.
- `expected-failures.json`: the known failing files with their triage class. The gate fails on a failing file not in
  the list, and on a listed file that passed (unless `flaky`).

## Re-running

```sh
node conformance/jmap/run.ts                        # clones to $TMPDIR/sjmap-ts/JMAP-TestSuite
node conformance/jmap/run.ts --only t/Mailbox --jobs 4
node conformance/jmap/run.ts --network host --host 127.0.0.1   # Linux, where host.docker.internal is absent
```

Ports default to 25600 (JMAP) and 25601 (admin). Run `npm run format` before committing a results file. Each failing file's innermost failed assertions and their
diagnostics are in the results JSON. To debug one file by hand, start `server.ts` and run
`docker run --rm -v <suite>:/suite:ro -v $PWD/conformance/jmap/perl:/adapter:ro -v <cfg>:/cfg:ro -w /suite
-e JMAP_SERVER_ADAPTER_FILE=/cfg/adapter.json s-jmap-testsuite-perl prove -v -Ilib -I/adapter t/<file>.t`, where
`<cfg>/adapter.json` is `{"adapter":"Haraka","base_uri":"http://host.docker.internal:25600","admin_uri":"http://host.docker.internal:25601"}`.

## Re-run (suite 2fa1934, 2026-11-29, after the fixes)

173 files: 159 pass, 10 fail, 4 skip (`pool_account_pair`). Of the 10, one was ours (`t/Mailbox/set/update/basic.t`:
server-set values sent back as strings, myRights paths) and is fixed since; four (b) files may now pass because the
server reports deeper `invalidProperties` paths and multipart-only `subParts` by default (marked `flaky` in
`expected-failures.json` until the next run). `t/MDN/foreign-account.t` expects `accountNotFound` where RFC 9007 says
`invalidArguments`; the server follows the RFC.

## First run (suite 2fa1934, 2026-11-29)

173 files: 140 pass, 29 fail, 4 skip (`pool_account_pair`). 12 failing files are our bugs (a), 17 are suite
assumptions (b), none are adapter problems (c). `t/basic.t` fails only when Perl's hash order sends the `#x`
reference before its create, and the receivedAt files pass when the clock is on a whole second, so these are marked
`flaky`.

With `receivedAt` truncated to whole seconds (a local experiment, reverted), the nine (b) receivedAt files pass,
so that difference hides no other failure.

### (a) Our bugs

Fixed after this run (2026-11-29, not yet re-run): 1 (create order), 2 (sortOrder), 3 (server-set values in a
patch), 4 (negative position, negative limit), 5 (LF in body values), 6 (`ThreadAssigner` joins replies to a recent
non-root member), 7 (`maxBodyValueBytes: null`), 8 (all invalid properties), 9 (account first). From (b),
`receivedAt` is now whole seconds and `bodyStructure` carries `subParts` by default. `expected-failures.json` still
lists the old run; refresh it with the next run.

Requests below are trimmed: `accountId` and `using` (core, mail) are implied.

1. **Creates are not ordered by creation-id references** (RFC 8620 §5.3: "the server MUST order the creates ... so
   that creates happen before their creation ids are referenced"). `t/basic.t`.
   `["Mailbox/set", {"create": {"z": {"name": "Z", "parentId": "#x"}, "x": {"name": "X"}}}]` creates `x` and answers
   `notCreated.z = {"type": "invalidProperties", "properties": ["parentId"], "description": "no such parent"}`.
2. **Mailbox `sortOrder` cannot be set** (RFC 8621 §2: `sortOrder` is a plain `UnsignedInt`, neither server-set nor
   immutable). Create silently stores 0 (`created.x.sortOrder: 0` for `"sortOrder": 55`); update answers
   `notUpdated.8 = {"type": "invalidProperties", "properties": ["sortOrder"], "description": "sortOrder cannot be
   changed"}`. So sorting by `sortOrder` is meaningless. `t/Mailbox/set/create/all-settable-fields-provided.t`,
   `t/Mailbox/set/update/basic.t`, `t/Mailbox/query/sorting-and-limiting.t`.
3. **Server-set properties equal to the current value are rejected in an update** (RFC 8620 §5.3 PatchObject: "Any
   server-set properties MAY be included in the patch if their value is identical to the current server value").
   Sending a whole Mailbox from `Mailbox/get` back with a new `name` answers `notUpdated.8 = {"type":
   "invalidProperties", "properties": ["id", "totalEmails", "unreadEmails", "totalThreads", "unreadThreads",
   "myRights"]}`. `t/Mailbox/set/update/basic.t`.
4. **`/query` ignores a negative `position` and accepts a negative `limit`** (RFC 8620 §5.5: a negative position "MUST
   be added to the total"; a negative limit "MUST be rejected with an invalidArguments error"). For three mailboxes,
   `["Mailbox/query", {"sort": [{"property": "name"}], "position": -1}]` answers `position: 0` and all three ids;
   `{"limit": -1}` answers two ids (it slices to -1). `t/Mailbox/query/sorting-and-limiting.t`.
5. **`EmailBodyValue.value` keeps CRLF** (RFC 8621 §4.1.4: "with any CRLF replaced with a single LF").
   `["Email/get", {"ids": [id], "properties": ["bodyValues"], "fetchAllBodyValues": true}]` on
   `t/corpus/emails/structured.eml` answers `"value": "This is text part A\r\n"`. `t/Email/get/text-body.t`,
   `t/Email/get/html-body.t`.
6. **A reply that references only a non-root thread member starts a new thread** (RFC 8621 §3 leaves the algorithm to
   the server, but `In-Reply-To`/`References` to a message in a thread is the basic signal). Import A
   (`Message-Id: <r1@x>`), B (`In-Reply-To`/`References: <r1@x>`), C (`In-Reply-To`/`References: <r2@x>`, B's id),
   all with the same subject: A and B share a `threadId`, C gets a new one. C is then the only message of its thread,
   so `{"filter": {"allInThreadHaveKeyword": "some"}}` matches it. `t/Email/query/filtering.t`.
7. **`maxBodyValueBytes: null` is accepted** (RFC 8621 §4.2: the type is `UnsignedInt`, not nullable): Email/get
   succeeds instead of answering `invalidArguments`. `-5`, `"1"`, `{}`, `[]` and `true` are rejected.
   `t/Email/get/max-body-value-bytes.t`.
8. **`invalidProperties` lists only the first invalid property** (RFC 8620 §5.3: the SetError "SHOULD also have ...
   properties ... that lists *all* the properties that were invalid"). `["Email/import", {"emails": {"new": {}}}]`
   answers `properties: ["blobId"]` (not also `mailboxIds`); an Email/set create with `bodyStructure` plus
   `textBody`, `htmlBody` and `attachments` names only one of the three. `t/Email/import/bad-values.t`,
   `t/Email/set/create/no-duplicate-structural-representations.t`.
9. **`queryChanges` checks support before the account** (RFC 8620 §3.6.2 `accountNotFound`). For an account outside
   the session, `EmailSubmission/queryChanges` and `Quota/queryChanges` answer `cannotCalculateChanges`; every other
   method answers `accountNotFound`. `t/EmailSubmission/foreign-account.t`, `t/Quota/foreign-account.t`.

### (b) Suite assumes Cyrus/Fastmail behaviour

- **`receivedAt` with milliseconds** (nine files under `t/Email/import` and `t/Email/set/create`): the suite's regex
  allows whole seconds only; RFC 8620 §1.4 permits a non-zero `time-secfrac`. Truncating `receivedAt` to seconds
  would also match IMAP's INTERNALDATE resolution: worth deciding.
- **`subParts` in `bodyStructure` without asking** (`t/Email/get/attachments.t`,
  `t/Email/get/body-structure-and-attachments.t`): RFC 8621 §4.2's default `bodyProperties` omit `subParts`, and
  the server honours that; it returns `subParts` when requested. Returning it by default for `bodyStructure` would be
  a pragmatic choice.
- **A non-text part from `bodyValues`** (`t/Email/set/create/attachments.t`): the suite creates an `image/jpeg`
  attachment by `partId`; RFC 8621 §4.1.4 defines `bodyValues` for `text/*` parts, and the server answers
  `invalidProperties` (`attachments/0/type`, "a partId part must be text"). The RFC is ambiguous.
- **`invalidProperties` path depth** (`t/Email/set/create/email-body-value-restrictions.t`,
  `t/Mailbox/set/create/immutable-fields.t`): the suite wants `bodyValues/text/isTruncated` and `myRights/mayReadItems`
  where the server names `bodyValues/text` and `myRights`. RFC 8620 §5.3 does not fix the depth.
- **Header form details** (`t/Email/set/create/header-header-field-name.t`): the suite expects the server to add a
  space before a Raw value set by `header:foo:all` (`" cat"`; RFC 8621 §4.1.2.1 Raw is the client's value as given)
  and to quote the display name `"Foo bar"` (RFC 5322 §3.2.5 allows the atoms `Foo bar`).
- **Default name collation** (`t/Mailbox/query/filtering-with-filter-operators.t`): the suite sorts with Perl `cmp`
  (`i;octet`, capitals first); RFC 8620 §5.5 leaves the default collation to the server, which uses a case-insensitive
  one.
- **Mailbox/queryChanges** (`t/Mailbox/queryChanges/basic.t`): the suite expects `canCalculateChanges: true`; RFC 8620
  §5.6 allows `cannotCalculateChanges`.
- Inside `t/Mailbox/query/sorting-and-limiting.t`, the suite also expects `position: 0` when `position` exceeds the
  total; RFC 8620 §5.5 says only that `ids` is empty, and the server echoes the position.
