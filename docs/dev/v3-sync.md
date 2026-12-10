# v3 sync

haraka/Haraka merged PRs checked against v4, through master `d10a6d5` (#3716). The next sync starts at the first PR merged after it.

Paths are under `packages/<group>/` or `plugins/`.

| PR | Status | Where |
| --- | --- | --- |
| [#3640](https://github.com/haraka/Haraka/pull/3640) | in v4 | plugins/plugin-bundled/src/status.ts, test/bundled.test.ts |
| [#3641](https://github.com/haraka/Haraka/pull/3641) | in v4 | legacy/plugins/tarpit.js (3.4.2 copy); legacy/test/parity.test.ts |
| [#3642](https://github.com/haraka/Haraka/pull/3642) | release |  |
| [#3646](https://github.com/haraka/Haraka/pull/3646) | in v4 | outbound/src/dsn-queue.ts logs the DSN with the bounced item's queue_id |
| [#3647](https://github.com/haraka/Haraka/pull/3647) | ported | outbound/src/dsn.ts textPart; a DSN returning 8-bit content is queued BODY=8BITMIME (dsn-queue.ts). MIME-Version was already there |
| [#3648](https://github.com/haraka/Haraka/pull/3648) | in v4 | v3-to-v4.md Plugins table names haraka-plugin-arc |
| [#3649](https://github.com/haraka/Haraka/pull/3649) | in v4 | kernel/haraka/src/smtp/body.ts; test/units.test.ts |
| [#3650](https://github.com/haraka/Haraka/pull/3650) | in v4 | plugin-bundled/test/smtp-proxy.test.ts |
| [#3651](https://github.com/haraka/Haraka/pull/3651) | in v4 | plugin-bundled/test/smtp-proxy.test.ts (an unreachable downstream answers 451) |
| [#3652](https://github.com/haraka/Haraka/pull/3652) | in v4 | core/src/context.ts, smtp/session.ts, plugin-bundled/src/status.ts |
| [#3653](https://github.com/haraka/Haraka/pull/3653) | release |  |
| [#3654](https://github.com/haraka/Haraka/pull/3654) | release |  |
| [#3656](https://github.com/haraka/Haraka/pull/3656) | n/a | v4 drops no privileges: smtp.ini user/group are not read (run it as that user) |
| [#3657](https://github.com/haraka/Haraka/pull/3657) | in v4 | legacy/src/runner.ts; legacy/test/runner.test.ts |
| [#3658](https://github.com/haraka/Haraka/pull/3658) | in v4 | smtp/src/server-engine.ts, wire/src/socket-driver.ts |
| [#3659](https://github.com/haraka/Haraka/pull/3659) | in v4 | sasl/src/sasl/authenticator.ts refuseControls, mechanisms.ts (PLAIN takes 3 fields), plugin-bundled/src/vpopmaild.ts |
| [#3660](https://github.com/haraka/Haraka/pull/3660) | in v4 | wire/test/driver.test.ts, legacy/test/compat.test.ts |
| [#3661](https://github.com/haraka/Haraka/pull/3661) | release |  |
| [#3663](https://github.com/haraka/Haraka/pull/3663) | in v4 | SNI contexts and ACME certs are Maps (wire/src/socket-driver.ts, onboard/src/acme/manager.ts); XCLIENT hosts a BlockList |
| [#3664](https://github.com/haraka/Haraka/pull/3664) | in v4 | sasl/src/sasl/mechanisms.ts cramMd5Mechanism (randomBytes(16)) |
| [#3665](https://github.com/haraka/Haraka/pull/3665) | in v4 | outbound/test/transport.test.ts |
| [#3666](https://github.com/haraka/Haraka/pull/3666) | in v4 | every package.json has a files allowlist |
| [#3667](https://github.com/haraka/Haraka/pull/3667) | in v4 | smtp/test/client.test.ts |
| [#3668](https://github.com/haraka/Haraka/pull/3668) | in v4 | wire/test/driver.test.ts |
| [#3669](https://github.com/haraka/Haraka/pull/3669) | in v4 | smtp/src/server-engine.ts; test/server-engine.test.ts |
| [#3670](https://github.com/haraka/Haraka/pull/3670) | n/a | INTERNALCMD removed (v3-to-v4.md, Removed) |
| [#3671](https://github.com/haraka/Haraka/pull/3671) | in v4 | smtp/src/client-engine.ts; test/client.test.ts |
| [#3672](https://github.com/haraka/Haraka/pull/3672) | in v4 | outbound/test/transport.test.ts |
| [#3673](https://github.com/haraka/Haraka/pull/3673) | in v4 | outbound/src/client.ts; deliver/test/lmtp-out.test.ts |
| [#3674](https://github.com/haraka/Haraka/pull/3674) | n/a | v4's SMTP client never sends XCLIENT |
| [#3675](https://github.com/haraka/Haraka/pull/3675) | in v4 | verification never depends on the client cert (wire/src/socket-driver.ts); guard test outbound/test/tls-modes.test.ts |
| [#3676](https://github.com/haraka/Haraka/pull/3676) | in v4 | plugin-bundled/src/downstream.ts; test/smtp-forward.test.ts |
| [#3677](https://github.com/haraka/Haraka/pull/3677) | in v4 | outbound/src/config.ts; test/tls-modes.test.ts |
| [#3678](https://github.com/haraka/Haraka/pull/3678) | in v4 | plugin-bundled/src/smtp-forward.ts; v3-to-v4.md |
| [#3679](https://github.com/haraka/Haraka/pull/3679) | in v4 | plugin-bundled/src/auth-proxy.ts; test/auth-proxy.test.ts |
| [#3680](https://github.com/haraka/Haraka/pull/3680) | release |  |
| [#3682](https://github.com/haraka/Haraka/pull/3682) | in v4 | smtp/test/v3-ported.test.ts; v3-to-v4.md Stricter SMTP |
| [#3683](https://github.com/haraka/Haraka/pull/3683) | in v4 | kernel/haraka/test/legacy-outbound.test.ts |
| [#3684](https://github.com/haraka/Haraka/pull/3684) | in v4 | kernel/haraka/src/legacy/outbound.ts |
| [#3685](https://github.com/haraka/Haraka/pull/3685) | in v4 | kernel/haraka/test/legacy-outbound.test.ts |
| [#3686](https://github.com/haraka/Haraka/pull/3686) | in v4 | kernel/haraka/src/legacy/outbound.ts |
| [#3687](https://github.com/haraka/Haraka/pull/3687) | in v4 | outbound/src/dsn.ts clean(); test/dsn.test.ts (CR and LF from a remote reply) |
| [#3688](https://github.com/haraka/Haraka/pull/3688) | in v4 | engines node >=24.22; OCSP stapling is native (kernel/haraka/src/ocsp.ts) |
| [#3689](https://github.com/haraka/Haraka/pull/3689) | n/a | test-only change |
| [#3690](https://github.com/haraka/Haraka/pull/3690) | in v4 | outbound/src/dsn.ts copies the original's header bytes, never decodes them |
| [#3691](https://github.com/haraka/Haraka/pull/3691) | release |  |
| [#3692](https://github.com/haraka/Haraka/pull/3692) | in v4 | outbound/test/transport.test.ts |
| [#3693](https://github.com/haraka/Haraka/pull/3693) | in v4 | plugin-bundled/test/smtp-proxy.test.ts |
| [#3694](https://github.com/haraka/Haraka/pull/3694) | release |  |
| [#3696](https://github.com/haraka/Haraka/pull/3696) | in v4 | smtp/test/server-engine.test.ts |
| [#3697](https://github.com/haraka/Haraka/pull/3697) | in v4 | smtp/test/v3-ported.test.ts, outbound/test/transport.test.ts |
| [#3698](https://github.com/haraka/Haraka/pull/3698) | in v4 | outbound/test/transport.test.ts |
| [#3699](https://github.com/haraka/Haraka/pull/3699) | in v4 | outbound/test/service.test.ts |
| [#3700](https://github.com/haraka/Haraka/pull/3700) | in v4 | outbound/test/transport.test.ts; v3-to-v4.md local_mx_ok |
| [#3701](https://github.com/haraka/Haraka/pull/3701) | in v4 | smtp/test/v3-ported.test.ts |
| [#3702](https://github.com/haraka/Haraka/pull/3702) | in v4 | kernel/haraka and legacy depend on @haraka/net-utils 2.1.1; v3 plugins get it for haraka-net-utils |
| [#3703](https://github.com/haraka/Haraka/pull/3703) | in v4 | smtp/test/v3-ported.test.ts, kernel/haraka/test/legacy.test.ts |
| [#3705](https://github.com/haraka/Haraka/pull/3705) | in v4 | smtp/test/legacy-replies.test.ts, v3-ported.test.ts |
| [#3707](https://github.com/haraka/Haraka/pull/3707) | in v4 | kernel/haraka/test/edges2.test.ts |
| [#3708](https://github.com/haraka/Haraka/pull/3708) | release |  |
| [#3710](https://github.com/haraka/Haraka/pull/3710) | in v4 | kernel/haraka/src/smtp/expansion.ts; test/rcpt-expand.test.ts |
| [#3711](https://github.com/haraka/Haraka/pull/3711) | in v4 | kernel/haraka/test/smtp.test.ts |
| [#3712](https://github.com/haraka/Haraka/pull/3712) | release |  |
| [#3715](https://github.com/haraka/Haraka/pull/3715) | in v4 | outbound/src/client.ts auth() takes only 235; guard test plugin-bundled/test/auth-proxy.test.ts |
| [#3716](https://github.com/haraka/Haraka/pull/3716) | other sync | domain table, outbound route hook |
| [#3717](https://github.com/haraka/Haraka/pull/3717) | ported | smtp/src/parser.ts isHostOrAddress, xclient.ts; kernel/haraka/src/smtp/session.ts (rDNS). No `helo` fail result: v4 records none of v3 core's helo results |
| [#3718](https://github.com/haraka/Haraka/pull/3718) | ported | sasl/src/sasl/service.ts (no mechanism before TLS for SMTP, IMAP, POP3, ManageSieve unless auth.ini plaintext_without_tls), smtp/src/server-engine.ts (530 to AUTH before STARTTLS, 503 to STARTTLS after AUTH); v3-to-v4.md |
| [#3719](https://github.com/haraka/Haraka/pull/3719) | other sync | in_host_list regexes |
| [#3720](https://github.com/haraka/Haraka/pull/3720) | ported | testing/src/fixtures (named ES exports, v2 responders, Connection.fail), legacy/src/connection.ts; v3-test-fixtures/README.md. Not ported: plain ES-module plugin files (no server loads one) |
