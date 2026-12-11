import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { createTestCa } from '../../../../../conformance/admin/acme/ca.ts'
import {
  describeChain,
  PEBBLE_IMAGE,
  parsePublishedPort,
  pebbleConfig,
  pebbleRunArgs,
  RESPONDER_PORT,
  summarize,
} from '../../../../../conformance/admin/acme/pebble.ts'
import { generateCertKey } from '../../src/onboard/acme/index.ts'

describe('pebble black-box runner (pure parts)', () => {
  it('points the VA at the responder port in the dev range', () => {
    assert.ok(RESPONDER_PORT >= 31800 && RESPONDER_PORT <= 31899)
    assert.deepEqual((pebbleConfig(31880) as { pebble: { httpPort: number } }).pebble.httpPort, 31880)
  })

  it('publishes on 127.0.0.1 only, mounts the config read-only, and runs the pinned image', () => {
    const args = pebbleRunArgs('/tmp/cfg', { PEBBLE_VA_ALWAYS_VALID: '1' })
    assert.deepEqual(args.slice(0, 2), ['-p', '127.0.0.1::14000'])
    assert.ok(args.includes('/tmp/cfg:/haraka:ro'))
    assert.ok(args.includes('PEBBLE_VA_NOSLEEP=1'))
    assert.ok(args.includes('PEBBLE_VA_ALWAYS_VALID=1'))
    assert.match(PEBBLE_IMAGE, /^ghcr\.io\/letsencrypt\/pebble@sha256:/)
    assert.deepEqual(args.slice(-3), [PEBBLE_IMAGE, '-config', '/haraka/pebble-config.json'])
  })

  it('reads the published port', () => {
    assert.equal(parsePublishedPort('127.0.0.1:55001\n'), 55001)
    assert.throws(() => parsePublishedPort(''), /no published port/)
  })

  it('summarises a chain and an error', () => {
    const ca = createTestCa('Summary CA')
    const leaf = ca.issue(generateCertKey(), ['a.example'], Date.UTC(2026, 0, 1), Date.UTC(2030, 0, 1))
    const chain = describeChain(leaf + ca.pem)
    assert.equal(chain.length, 2)
    assert.equal(chain[0]?.san, 'DNS:a.example')
    assert.equal(chain[1]?.san, undefined)
    const text = summarize({
      image: 'img',
      names: ['a.example'],
      status: 'invalid',
      error: 'boom',
      chain,
      elapsedMs: 5,
    })
    assert.match(
      text,
      /^pebble img: a\.example -> invalid in 5 ms\n {2}error: boom\n {2}\[0\] CN=a\.example <- CN=Summary CA until 2030-01-01T00:00:00\.000Z \(DNS:a\.example\)\n {2}\[1\]/,
    )
    assert.deepEqual(describeChain('nothing'), [])
  })
})
