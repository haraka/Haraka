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

The parts are also published as `@haraka/*` libraries ([publishing plan](docs/plans/publishing.md)).

## Install

Node 24.22 or later.

```sh
npm i -g haraka-suite
haraka-suite quickstart example.com --dir /srv/haraka
haraka-suite -c /srv/haraka
```

[User guide](docs/guide/README.md). Coming from Haraka v3: [upgrade guide](packages/kernel/haraka/v3-to-v4.md),
[v3 code → v4 code](packages/kernel/haraka/internals-v3-to-v4.md).

## Development

One npm workspace: packages under `packages/<group>/`, plugins under `plugins/`
([layout](docs/dev/README.md#repo-layout)).

```sh
npm ci
npm run ci        # licences, lint, format:check, typecheck, coverage gate, build
```

Rules for contributors and agents: [AGENTS.md](AGENTS.md) (the Haraka family rules) and
[packages/AGENTS.md](packages/AGENTS.md) (v4). Tooling: [docs/dev](docs/dev/README.md). Benchmarks:
[docs/BENCHMARKS.md](docs/BENCHMARKS.md), bulk sending: [docs/BENCHMARKS-BULK.md](docs/BENCHMARKS-BULK.md). Open
questions: [docs/OPEN-QUESTIONS.md](docs/OPEN-QUESTIONS.md).

[ci-img]: https://github.com/haraka/Haraka/actions/workflows/ci.yml/badge.svg?branch=v4
[ci-url]: https://github.com/haraka/Haraka/actions/workflows/ci.yml?branch=v4
[cov-img]: https://codecov.io/github/haraka/Haraka/coverage.svg?branch=v4
[cov-url]: https://codecov.io/github/haraka/Haraka?branch=v4
[qlty-img]: https://qlty.sh/gh/haraka/projects/Haraka/maintainability.svg
[qlty-url]: https://qlty.sh/gh/haraka/projects/Haraka
