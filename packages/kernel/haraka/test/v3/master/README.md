Haraka v3 master (15e2522, haraka/Haraka#3755, MIT): its tests of the bundled plugins in `test/plugins/`, the
`test/config/` files they read and its `config/host_list`, unmodified. `../plugin-suites.test.ts` runs them from here
against `../../../plugins/` through @haraka/v3-test-fixtures, and says which do not run and why.
