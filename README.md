# Haraka v4

[![Test][ci-img]][ci-url] [![Cover][cov-img]][cov-url] [![Qlty][qlty-img]][qlty-url]

Haraka v4 is the next major version of [Haraka](https://harakamail.com), the Node.js mail server, written in
TypeScript. It is pre-release: nothing is published on npm yet. Haraka v3 lives on the `master` branch.

Two packages install it:

- `haraka`: the mail server (MTA). SMTP in and out, the queue, outbound delivery with DSNs, native SPF, DKIM, ARC and
  DMARC, and the v3 plugin API: an existing v3 config directory and installed `haraka-plugin-*` packages work
  unchanged.
- `haraka-suite`: `haraka` plus the mailbox suite. Store, local delivery, Sieve, IMAP, POP3, JMAP, CalDAV/CardDAV,
  ManageSieve, webmail, an admin UI, onboarding (DNS, ACME, DKIM keys) and MCP.

Reusable parts are also published: `@haraka/smtp`, `@haraka/sieve`, `haraka/mailauth`, `@haraka/message-index`,
`@haraka/otel`, the test kits `@haraka/testing` and `@haraka/v3-test-fixtures`, and `@haraka/postgres` with every
PostgreSQL and YugabyteDB driver (install it beside `haraka` or `haraka-suite` to use Postgres).

## Install

Node 24.22 or later.

```sh
sudo npm i -g haraka-suite
sudo useradd --system --create-home --home-dir /srv/haraka haraka
sudo -u haraka haraka-suite quickstart example.com --dir /srv/haraka --ip 203.0.113.10
```

Then [run it as a service](https://harakamail.com/start/mail-server#run-it-as-a-service).

Documentation is at [harakamail.com](https://harakamail.com): the [install guide](https://harakamail.com/guides/install),
[writing plugins](https://harakamail.com/plugins/writing) and the [benchmarks](https://harakamail.com/benchmarks). Coming
from Haraka v3: [upgrading](https://harakamail.com/start/from-v3) and
[every change from v3 to v4](https://harakamail.com/start/v3-to-v4).

Questions and announcements: the [Haraka mailing list](https://harakamail.com/lists/haraka@harakamail.com/).

## Development

One npm workspace: packages under `packages/<group>/`, plugins under `plugins/`
([layout](docs/dev/README.md#repo-layout)).

```sh
npm ci
npm run ci        # licences, lint, format:check, typecheck, coverage gate, build
```

Rules for contributors and agents: [AGENTS.md](AGENTS.md) (the Haraka family rules) and
[packages/AGENTS.md](packages/AGENTS.md) (v4). Tooling: [docs/dev](docs/dev/README.md). Open questions:
[docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md). The docs under `docs/` and the package READMEs are the source of
harakamail.com, which rebuilds when they change.

[ci-img]: https://github.com/haraka/Haraka/actions/workflows/ci.yml/badge.svg?branch=v4
[ci-url]: https://github.com/haraka/Haraka/actions/workflows/ci.yml?branch=v4
[cov-img]: https://codecov.io/github/haraka/Haraka/coverage.svg?branch=v4
[cov-url]: https://codecov.io/github/haraka/Haraka?branch=v4
[qlty-img]: https://qlty.sh/gh/haraka/projects/Haraka/maintainability.svg
[qlty-url]: https://qlty.sh/gh/haraka/projects/Haraka
