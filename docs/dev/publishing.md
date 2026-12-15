# Publishing

Each published package has its own version, written by [changesets](https://github.com/changesets/changesets)
(`.changeset/config.json`):

- `haraka` and `haraka-suite` are a fixed group: every release of one releases the other at the same version. The
  Docker image is tagged with it.
- A workspace dependency names the exact version of its package (`test/package-split.test.ts`). When a library is
  released, `changeset version` releases each package that depends on it as a patch, with the new pin.
- The add-ons (`@haraka/otel`, `@haraka/postgres`, `@haraka/testing`, `@haraka/v3-test-fixtures`) take `haraka` and
  `haraka-suite` as peers with a `^` range. With `onlyUpdatePeerDependentsWhenOutOfRange`, an add-on is released for
  its own changesets and when a `haraka` release leaves its range; changesets otherwise releases every peer dependent
  as a major on each minor release of `haraka`.
- Prerelease mode (`.changeset/pre.json`, tag `alpha`): every release is `4.0.0-alpha.<n>`, `<n>` one above the
  package's last. `npx changeset pre exit` before the release of 4.0.0.

Each package's changes are in its `CHANGELOG.md`; the root `CHANGELOG.md` has the history up to 4.0.0-alpha.3.

## Adding a changeset

Each change to a published package's `src/` comes with a changeset in the same commit:

```sh
npx changeset add --patch @haraka/smtp -m 'fix(smtp): refuse NUL in DATA'
npx changeset add --minor haraka,@haraka/smtp -m 'feat(smtp): add the LIMITS extension'
```

- The message is the package's CHANGELOG line: under 50 characters, Conventional Commits, imperative mood.
- `--patch`, `--minor` and `--major` take comma-separated package names. Choose the type as for 4.x; until
  `pre exit`, each type gives the next alpha.
- An empty changeset (`npx changeset add --empty`) names no package, so it satisfies the check for none: every `src/`
  change needs a changeset that names its package.
- A dependent package needs no changeset of its own; `changeset version` releases it.

CI fails a pull request or push when a published package's `src/` changed since the base commit and no changeset
added since then names it (`tools/changeset-check.ts`, job `changeset` in `.github/workflows/ci.yml`). A release
commit passes, since it changes each version.

## Cutting a release

1. On an up-to-date `v4`: `npm run changeset:version`. It writes each released package's version, the pins on it, its
   `CHANGELOG.md`, and `package-lock.json`. In prerelease mode the used changesets move to `.changeset/pre/`.
2. Review the diff. `npx changeset publish-plan` lists the versions that are not on npm yet; `npm publish --dry-run
--tag next -w <name>` packs one of them.
3. Commit (`Release haraka@4.0.0-alpha.4`, naming each released package) and push to `v4`.

The push runs `.github/workflows/release.yml` with the haraka org's reusable workflows (their `independent` input):
`npm run ci`, then for each
workspace whose version is not on npm a `<name>@<version>` tag and GitHub release, and the publish: npm through
trusted publishing with provenance (no stored token), `next` dist-tag for a prerelease, `haraka` again as `Haraka`,
and a GitHub Packages copy under `@haraka/`. When `haraka` was released, the `docker` job pushes the image from the
tag `haraka@<version>`. A `workflow_dispatch` with a `haraka@<version>` tag builds that image again.

With the repository variable `DOCKERHUB_IMAGE` set (`harakamail/haraka`), the image is also pushed to Docker Hub, and
`.github/workflows/dockerhub-readme.yml` sets the Docker Hub overview from `packages/kernel/suite/docker/DOCKERHUB.md`
on each change to it (or on dispatch). Both use the secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`. The push needs
a token with Read & Write scope; editing the overview needs **Read, Write, Delete**
([peter-evans/dockerhub-description](https://github.com/peter-evans/dockerhub-description#action-inputs)), and the
user must be an admin of the repository when it belongs to an organization.

The publish skips `changeset publish`: in prerelease mode it publishes to the `alpha` dist-tag and refuses `--tag next`,
and it publishes neither the `Haraka` nor the GitHub Packages copy.
