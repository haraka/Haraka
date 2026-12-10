import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { failures, fileResult, parseTap } from '../../conformance/jmap/tap.ts'

const nested = `# tests
    # test from t/x.t
        # inner
            ok 1 - fine
            not ok 2 - mailbox updated
            #   Failed test 'mailbox updated'
            #    got : 'a'
            1..2
        not ok 1 - inner
        # Failed test 'inner'
        ok 2 - skipped one # SKIP no server support
        not ok 3 - known gap # TODO later
        1..3
    not ok 1 - test from t/x.t
    1..1
not ok 1 - tests
# Looks like you failed 1 test of 1.
1..1
`

describe('JMAP-TestSuite TAP', () => {
  it('nests subtests and attaches diagnostics to their points', () => {
    const doc = parseTap(nested)
    assert.deepEqual(doc.plan, { count: 1 })
    const top = doc.points[0]
    assert.equal(top?.name, 'tests')
    assert.deepEqual(top?.diag, ['Looks like you failed 1 test of 1.'])
    const routine = top?.children[0]?.children ?? []
    assert.deepEqual(
      routine.map((p) => [p.ok, p.name, p.directive, p.reason]),
      [
        [false, 'inner', undefined, undefined],
        [true, 'skipped one', 'skip', 'no server support'],
        [false, 'known gap', 'todo', 'later'],
      ],
    )
    assert.deepEqual(failures(doc.points), [
      {
        name: 'tests > test from t/x.t > inner > mailbox updated',
        diag: ["  Failed test 'mailbox updated'", "   got : 'a'"],
      },
    ])
  })

  it('keeps comments before the first point of a subtest, and top-level ones', () => {
    const doc = parseTap('# preamble\n# Subtest: s\n    # early\n    ok 1 - inner\n    1..1\nok 1 - s\n1..1\n')
    assert.deepEqual(doc.diag, ['preamble'])
    assert.equal(doc.points[0]?.children[0]?.name, 'inner')
    assert.deepEqual(doc.points[0]?.diag, ['early'])
  })

  it('reads skip-all plans and bail-outs', () => {
    assert.deepEqual(parseTap('1..0 # SKIP needs pool_account_pair\n').plan, {
      count: 0,
      skip: 'needs pool_account_pair',
    })
    assert.equal(parseTap('ok 1\nBail out! no server\n').bailOut, 'no server')
  })
})

describe('JMAP-TestSuite file results', () => {
  it('passes a clean file and skips a skip-all file', () => {
    assert.deepEqual(fileResult('ok 1 - a\nnot ok 2 - b # TODO x\n1..2\n', 0), {
      status: 'pass',
      exit: 0,
      tests: 2,
      failed: 0,
      failures: [],
    })
    assert.deepEqual(fileResult('1..0 # SKIP test requires implementation of pool_account_pair\n', 0), {
      status: 'skip',
      exit: 0,
      tests: 0,
      failed: 0,
      skipReason: 'test requires implementation of pool_account_pair',
      failures: [],
    })
  })

  it('fails on failed points, with their diagnostics', () => {
    const r = fileResult(nested, 1)
    assert.equal(r.status, 'fail')
    assert.deepEqual(r.failures, ['tests > test from t/x.t > inner > mailbox updated'])
    assert.equal(
      r.diag,
      "tests > test from t/x.t > inner > mailbox updated:\n  Failed test 'mailbox updated'\n   got : 'a'",
    )
  })

  it('fails a file that died, ran short, bailed out or exited badly', () => {
    const died = fileResult("ok 1 - a\nCan't locate Foo.pm\n", 2)
    assert.deepEqual(died.failures, ['no plan: the file died'])
    assert.match(died.diag ?? '', /output ends:\nok 1 - a\nCan't locate Foo.pm/)
    assert.deepEqual(fileResult('1..2\nok 1\n', 0).failures, ['planned 2 tests, ran 1'])
    assert.deepEqual(fileResult('ok 1\n1..1\n', 255).failures, ['exit 255'])
    assert.deepEqual(fileResult('ok 1\nBail out! gone\n1..1\n', 0).failures, ['bail out: gone'])
  })
})
