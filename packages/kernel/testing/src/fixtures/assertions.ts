// biome-ignore-all lint/suspicious/noExplicitAny: v3 compat objects and plugin APIs are untyped; plugins add expando properties
import assert from 'node:assert/strict'

import * as constants from '@haraka/constants'

const denyCodes = new Set([constants.deny, constants.denysoft, constants.denydisconnect, constants.denysoftdisconnect])

const split = (r: unknown) =>
  r && typeof r === 'object' && 'rc' in r ? (r as { rc: unknown; msg: unknown }) : { rc: r, msg: undefined }

function matchMsg(msg: unknown, expected?: RegExp | string) {
  if (expected === undefined) return
  const haystack = String(msg ?? '')
  if (expected instanceof RegExp) assert.match(haystack, expected)
  else assert.ok(haystack.includes(expected), `expected msg to include '${expected}', got '${haystack}'`)
}

export function assertCont(r: unknown) {
  const { rc } = split(r)
  if (rc !== undefined && rc !== constants.cont) assert.fail(`expected CONT (or undefined), got ${rc}`)
}

export function assertOk(r: unknown, msgMatcher?: RegExp | string) {
  const { rc, msg } = split(r)
  assert.equal(rc, constants.ok, `expected OK, got ${rc}`)
  matchMsg(msg, msgMatcher)
}

export function assertDeny(r: unknown, msgMatcher?: RegExp | string, code?: number) {
  const { rc, msg } = split(r)
  if (code !== undefined) assert.equal(rc, code, `expected code ${code}, got ${rc}`)
  else if (!denyCodes.has(rc as number)) assert.fail(`expected a DENY* code, got ${rc}`)
  matchMsg(msg, msgMatcher)
}

export function assertResult(
  connection: { results: { get(n: string): any } },
  pluginOrName: string | { name: string },
  kind: string,
  matcher?: RegExp | string,
) {
  const name = typeof pluginOrName === 'string' ? pluginOrName : pluginOrName.name
  const result = connection.results.get(name)
  assert.ok(result, `no results for plugin '${name}'`)
  const bucket = result[kind]
  assert.ok(Array.isArray(bucket), `result kind '${kind}' is not an array on plugin '${name}'`)
  if (matcher === undefined) {
    assert.ok(bucket.length, `expected results.${kind} to be non-empty for plugin '${name}'`)
    return
  }
  const found = bucket.some((e: unknown) =>
    matcher instanceof RegExp ? matcher.test(String(e)) : String(e).includes(matcher),
  )
  assert.ok(
    found,
    `no entry matching ${matcher} in results.${kind} for plugin '${name}' (got: ${JSON.stringify(bucket)})`,
  )
}
