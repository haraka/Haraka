# @haraka/v3-test-fixtures

The `haraka-test-fixtures` 1.7.2 API for v3 plugin test suites, on v4's compat layer. It is the CommonJS export of
`@haraka/testing`'s fixtures ([testing README](../testing/README.md)).

A v3 plugin's suite installs it under the v3 name and runs unchanged:

```sh
npm i -D haraka-test-fixtures@npm:@haraka/v3-test-fixtures@next
```

From a v4 checkout instead: `npm i -D haraka-test-fixtures@file:<v4>/packages/kernel/v3-test-fixtures`.
