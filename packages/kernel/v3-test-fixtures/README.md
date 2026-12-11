# @haraka/v3-test-fixtures

The `@haraka/test-fixtures` 2 API (and the `haraka-test-fixtures` 1.7.2 one) for v3 plugin test suites, on v4's compat
layer. It is `@haraka/testing`'s fixtures ([testing README](../testing/README.md)): `require()` gets the CommonJS
export, `import` the named exports.

A v3 plugin's suite installs it under the name it loads, and runs unchanged:

```sh
npm i -D @haraka/test-fixtures@npm:@haraka/v3-test-fixtures@next   # suites on @haraka/test-fixtures 2
npm i -D haraka-test-fixtures@npm:@haraka/v3-test-fixtures@next    # suites on haraka-test-fixtures 1.x
```

`haraka` is its peer: npm installs it beside the fixtures.

From a v4 checkout instead: `npm i -D @haraka/test-fixtures@file:<v4>/packages/kernel/v3-test-fixtures` (or
`haraka-test-fixtures@file:…`).

It keeps what 2.0 removed (`util_hmailitem`). Unlike 2.0, it does not load a plain `<name>.js` plugin written as an ES
module: neither v3 nor v4 runs one.
