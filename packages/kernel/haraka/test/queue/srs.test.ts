import assert from 'node:assert/strict'
import { test } from 'node:test'
import { srsForward, srsLookup } from '#queue'

const opts = { secret: 'srs-test-secret', domain: 'fwd.example', now: () => 1_772_445_600_000 }

test('srsLookup: a hash field that is not ASCII is a forgery, not an exception', () => {
  for (const local of ['SRS0=ééé1=AA=x.example=y', 'SRS0=İİİİ=AA=x.example=y', 'SRS1=ééé1=x.example==AA=y'])
    assert.equal(srsLookup(`${local}@fwd.example`, opts), null)
})

test('srsLookup: the address srsForward made maps back, whatever the case of its hash', () => {
  const rewritten = srsForward('alice@x.example', opts)
  assert.deepEqual(srsLookup(rewritten, opts), { address: 'alice@x.example', verified: true })
  const [local, domain] = rewritten.split('@') as [string, string]
  assert.deepEqual(srsLookup(`${local.toUpperCase()}@${domain}`, opts)?.verified, true)
})
