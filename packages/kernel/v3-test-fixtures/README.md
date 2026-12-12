# @haraka/v3-test-fixtures

The `@haraka/test-fixtures` 3.1 API (and the 2.x and `haraka-test-fixtures` 1.7.2 ones) for v3 plugin test suites, on
v4's compat layer. It is `@haraka/testing`'s fixtures ([testing README](../testing/README.md)): `require()` gets the CommonJS
export, `import` the named exports.

A v3 plugin's suite installs it under the name it loads, and runs unchanged:

```sh
npm i -D @haraka/test-fixtures@npm:@haraka/v3-test-fixtures@next   # suites on @haraka/test-fixtures 2 or 3
npm i -D haraka-test-fixtures@npm:@haraka/v3-test-fixtures@next    # suites on haraka-test-fixtures 1.x
```

`haraka` is its peer: npm installs it beside the fixtures.

From a v4 checkout instead: `npm i -D @haraka/test-fixtures@file:<v4>/packages/kernel/v3-test-fixtures` (or
`haraka-test-fixtures@file:…`).

As in 3.1, `transaction.end_data()`, `connection.init_transaction()` and the message stream's `get_data()` and
`add_line_end()` return promises, and `init_transaction()` starts the transaction before it returns. Unlike 3.x, they
also still take the callbacks of 2.x suites, and it keeps what 2.0 removed (`util_hmailitem`).
