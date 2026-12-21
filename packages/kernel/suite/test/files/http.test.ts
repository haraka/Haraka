import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  contentDisposition,
  type ConditionalHeaders,
  downloadHeaders,
  evaluateConditions,
  httpDate,
  ifRangeAllows,
  parseHttpDate,
  parseRange,
  type RangeOutcome,
  rangeHeaders,
  safeMediaType,
} from '#files'

const partial = (start: number, end: number): RangeOutcome => ({ kind: 'partial', range: { start, end } })
const FULL: RangeOutcome = { kind: 'full' }
const UNSAT: RangeOutcome = { kind: 'unsatisfiable' }

describe('parseRange (RFC 9110 §14.2)', () => {
  const cases: [string | null, number, RangeOutcome][] = [
    [null, 10, FULL],
    ['bytes=0-3', 10, partial(0, 4)],
    ['bytes=2-', 10, partial(2, 10)],
    ['bytes=-3', 10, partial(7, 10)],
    ['bytes=-30', 10, partial(0, 10)],
    ['bytes=8-100', 10, partial(8, 10)],
    ['bytes=9-9', 10, partial(9, 10)],
    ['BYTES = 1-2', 10, partial(1, 3)],
    ['bytes= 1-2 ', 10, partial(1, 3)],
    ['bytes=10-', 10, UNSAT],
    ['bytes=10-12', 10, UNSAT],
    ['bytes=-0', 10, UNSAT],
    ['bytes=0-', 0, UNSAT],
    ['bytes=-5', 0, UNSAT],
    ['bytes=99999999999999999999-', 10, UNSAT],
    ['bytes=5-2', 10, FULL],
    ['bytes=0-1,4-5', 10, FULL],
    ['bytes=-', 10, FULL],
    ['bytes=a-b', 10, FULL],
    ['bytes=1-b', 10, FULL],
    ['bytes=-b', 10, FULL],
    ['bytes=1', 10, FULL],
    ['bytes=1-2-3', 10, FULL],
    ['items=0-3', 10, FULL],
    ['0-3', 10, FULL],
  ]
  for (const [header, size, expected] of cases)
    it(`${JSON.stringify(header)} of ${size} bytes`, () => assert.deepEqual(parseRange(header, size), expected))
})

describe('rangeHeaders', () => {
  it('describes a full body, a slice and an unsatisfiable range', () => {
    assert.deepEqual(rangeHeaders(FULL, 10), { 'content-length': '10' })
    assert.deepEqual(rangeHeaders(partial(2, 5), 10), { 'content-range': 'bytes 2-4/10', 'content-length': '3' })
    assert.deepEqual(rangeHeaders(UNSAT, 10), { 'content-range': 'bytes */10' })
  })
})

describe('dates', () => {
  it('writes IMF-fixdate in whole seconds', () => {
    assert.equal(httpDate(Date.UTC(2026, 11, 21, 8, 49, 37, 999)), 'Mon, 21 Dec 2026 08:49:37 GMT')
  })

  it('reads IMF-fixdate and the RFC 850 form, and nothing without GMT', () => {
    assert.equal(parseHttpDate('Mon, 21 Dec 2026 08:49:37 GMT'), Date.UTC(2026, 11, 21, 8, 49, 37))
    assert.equal(parseHttpDate('Sunday, 06-Nov-94 08:49:37 GMT'), Date.UTC(1994, 10, 6, 8, 49, 37))
    assert.equal(parseHttpDate('Sun Nov  6 08:49:37 1994'), null)
    assert.equal(parseHttpDate('yesterday GMT'), null)
    assert.equal(parseHttpDate(''), null)
  })
})

describe('ifRangeAllows', () => {
  const current = { etag: 'ab12', modified: Date.UTC(2026, 11, 21, 8, 49, 37, 400) }
  it('allows a range without the header', () => assert.equal(ifRangeAllows(null, current), true))
  it('allows a strong tag that matches and refuses one that differs', () => {
    assert.equal(ifRangeAllows('"ab12"', current), true)
    assert.equal(ifRangeAllows('"zz"', current), false)
  })
  it('never matches a weak tag', () => assert.equal(ifRangeAllows('W/"ab12"', current), false))
  it('needs the date to equal Last-Modified exactly', () => {
    assert.equal(ifRangeAllows('Mon, 21 Dec 2026 08:49:37 GMT', current), true)
    assert.equal(ifRangeAllows('Mon, 21 Dec 2026 08:49:38 GMT', current), false)
    assert.equal(ifRangeAllows('Mon, 21 Dec 2026 08:49:36 GMT', current), false)
    assert.equal(ifRangeAllows('garbage', current), false)
    assert.equal(ifRangeAllows('"unterminated', current), false)
  })
})

describe('evaluateConditions (RFC 9110 §13.2.2)', () => {
  const none: ConditionalHeaders = { ifMatch: null, ifNoneMatch: null, ifModifiedSince: null, ifUnmodifiedSince: null }
  const modified = Date.UTC(2026, 11, 21, 8, 0, 0)
  const current = { etag: 'ab12', modified }
  const before = 'Mon, 21 Dec 2026 07:00:00 GMT'
  const same = 'Mon, 21 Dec 2026 08:00:00 GMT'
  const after = 'Mon, 21 Dec 2026 09:00:00 GMT'
  const run = (method: string, h: Partial<ConditionalHeaders>, c: typeof current | null = current) =>
    evaluateConditions(method, { ...none, ...h }, c)

  it('proceeds without conditions', () => assert.equal(run('GET', {}), 'proceed'))

  it('If-Match: * needs the resource, a list needs a strong match', () => {
    assert.equal(run('PUT', { ifMatch: '*' }), 'proceed')
    assert.equal(run('PUT', { ifMatch: '*' }, null), 'precondition-failed')
    assert.equal(run('PUT', { ifMatch: '"zz", "ab12"' }), 'proceed')
    assert.equal(run('PUT', { ifMatch: '"zz"' }), 'precondition-failed')
    assert.equal(run('PUT', { ifMatch: 'W/"ab12"' }), 'precondition-failed')
    assert.equal(run('PUT', { ifMatch: '"ab12"' }, null), 'precondition-failed')
  })

  it('ignores a malformed If-Match', () => assert.equal(run('PUT', { ifMatch: 'ab12' }), 'proceed'))

  it('If-Unmodified-Since fails only for a later change, and only without If-Match', () => {
    assert.equal(run('PUT', { ifUnmodifiedSince: before }), 'precondition-failed')
    assert.equal(run('PUT', { ifUnmodifiedSince: same }), 'proceed')
    assert.equal(run('PUT', { ifUnmodifiedSince: after }), 'proceed')
    assert.equal(run('PUT', { ifUnmodifiedSince: 'garbage' }), 'proceed')
    assert.equal(run('PUT', { ifUnmodifiedSince: before }, null), 'proceed')
    assert.equal(run('PUT', { ifMatch: '"ab12"', ifUnmodifiedSince: before }), 'proceed')
  })

  it('If-None-Match: a hit is 304 for GET and HEAD, 412 otherwise; weak tags compare', () => {
    assert.equal(run('GET', { ifNoneMatch: '"ab12"' }), 'not-modified')
    assert.equal(run('HEAD', { ifNoneMatch: 'W/"ab12"' }), 'not-modified')
    assert.equal(run('GET', { ifNoneMatch: '*' }), 'not-modified')
    assert.equal(run('PUT', { ifNoneMatch: '*' }), 'precondition-failed')
    assert.equal(run('PUT', { ifNoneMatch: '"ab12"' }), 'precondition-failed')
    assert.equal(run('PUT', { ifNoneMatch: '*' }, null), 'proceed')
    assert.equal(run('GET', { ifNoneMatch: '"zz"' }), 'proceed')
    assert.equal(run('GET', { ifNoneMatch: 'garbage' }), 'proceed')
  })

  it('If-Modified-Since gives 304 to GET and HEAD when nothing changed, and only without If-None-Match', () => {
    assert.equal(run('GET', { ifModifiedSince: same }), 'not-modified')
    assert.equal(run('GET', { ifModifiedSince: after }), 'not-modified')
    assert.equal(run('GET', { ifModifiedSince: before }), 'proceed')
    assert.equal(run('GET', { ifModifiedSince: 'garbage' }), 'proceed')
    assert.equal(run('PUT', { ifModifiedSince: after }), 'proceed')
    assert.equal(run('GET', { ifModifiedSince: after }, null), 'proceed')
    assert.equal(run('GET', { ifNoneMatch: '"zz"', ifModifiedSince: after }), 'proceed')
  })

  it('checks If-Match before If-None-Match', () => {
    assert.equal(run('GET', { ifMatch: '"zz"', ifNoneMatch: '"ab12"' }), 'precondition-failed')
  })
})

describe('safeMediaType', () => {
  it('keeps a well-formed type with its parameters', () => {
    assert.equal(safeMediaType('text/plain; charset=utf-8'), 'text/plain; charset=utf-8')
    assert.equal(safeMediaType('image/svg+xml'), 'image/svg+xml')
  })

  it('serves anything else as octet-stream', () => {
    for (const bad of [
      null,
      '',
      'plain',
      'a/b/c',
      '/b',
      'a/',
      'te xt/plain',
      'text/plain\r\nx: y',
      'text/plain;\u007f',
      'text/\u00fc',
    ])
      assert.equal(safeMediaType(bad), 'application/octet-stream', JSON.stringify(bad))
  })

  it('serves a JavaScript type as octet-stream, which nosniff would let run', () => {
    for (const js of [
      'text/javascript',
      'Application/JavaScript; charset=utf-8',
      'text/ecmascript',
      'application/x-javascript',
      'text/jscript',
      'text/livescript',
      'text/javascript1.5',
    ])
      assert.equal(safeMediaType(js), 'application/octet-stream', js)
    assert.equal(safeMediaType('text/javascript1.9'), 'text/javascript1.9')
  })
})

describe('contentDisposition', () => {
  it('sends an ASCII fallback and the exact name', () => {
    assert.equal(contentDisposition('a b.txt'), `attachment; filename="a b.txt"; filename*=UTF-8''a%20b.txt`)
    assert.equal(
      contentDisposition('Grüße (1).txt'),
      `attachment; filename="Gr__e (1).txt"; filename*=UTF-8''Gr%C3%BC%C3%9Fe%20%281%29.txt`,
    )
  })

  it('keeps quotes, backslashes and percent signs out of the fallback and out of the parameter syntax', () => {
    assert.equal(contentDisposition('a"b\\c%d'), `attachment; filename="a_b_c_d"; filename*=UTF-8''a%22b%5Cc%25d`)
    assert.equal(contentDisposition("it's*"), `attachment; filename="it's*"; filename*=UTF-8''it%27s%2A`)
  })
})

describe('downloadHeaders', () => {
  const info = {
    name: 'report.html',
    mediaType: 'text/html',
    etag: 'ab12',
    modified: Date.UTC(2026, 11, 21, 8, 49, 37),
  }

  it('never lets the browser render an upload on the mail origin', () => {
    const h = downloadHeaders(info)
    assert.match(h['content-disposition'] as string, /^attachment;/)
    assert.equal(h['content-security-policy'], "default-src 'none'; sandbox")
    assert.equal(h['x-content-type-options'], 'nosniff')
    assert.equal(h['cross-origin-resource-policy'], 'same-origin')
    assert.equal(h['content-type'], 'text/html')
  })

  it('carries the validators and range support', () => {
    const h = downloadHeaders(info)
    assert.equal(h.etag, '"ab12"')
    assert.equal(h['last-modified'], 'Mon, 21 Dec 2026 08:49:37 GMT')
    assert.equal(h['accept-ranges'], 'bytes')
    assert.equal(h['cache-control'], 'private, no-cache')
  })

  it('leaves out the validators a download does not have', () => {
    const h = downloadHeaders({ ...info, etag: null, modified: null, mediaType: null })
    assert.equal('etag' in h, false)
    assert.equal('last-modified' in h, false)
    assert.equal(h['content-type'], 'application/octet-stream')
  })
})
