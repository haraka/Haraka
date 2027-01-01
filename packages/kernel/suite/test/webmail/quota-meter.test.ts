import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ACCENTS } from '../../src/webmail/appearance.ts'
import { CRITICAL_AT, meterLevel, meterShare, WARN_AT } from '../../src/webmail/quota.ts'
import { block, colour, pair, ratio } from './support/css-colours.ts'

const at = (percent: number) => ({ used: percent, limit: 100 })

describe('storage meter', () => {
  it('is ok below 80 %, a warning from 80 %, critical from 95 %', () => {
    assert.equal(WARN_AT, 0.8)
    assert.equal(CRITICAL_AT, 0.95)
    assert.equal(meterLevel(at(0)), 'ok')
    assert.equal(meterLevel(at(79)), 'ok')
    assert.equal(meterLevel(at(80)), 'warn')
    assert.equal(meterLevel(at(94)), 'warn')
    assert.equal(meterLevel(at(95)), 'critical')
    assert.equal(meterLevel(at(100)), 'critical')
    assert.equal(meterLevel(at(130)), 'critical')
  })

  it('reads a fractional limit without rounding a level away', () => {
    assert.equal(meterLevel({ used: 80, limit: 100.5 }), 'ok')
    assert.equal(meterLevel({ used: 953, limit: 1000 }), 'critical')
  })

  it('fills the bar by the share used, never past full', () => {
    assert.equal(meterShare(at(0)), 0)
    assert.equal(meterShare(at(50)), 0.5)
    assert.equal(meterShare(at(250)), 1)
  })

  it('has no room to give when the limit is zero', () => {
    assert.equal(meterShare({ used: 0, limit: 0 }), 1)
    assert.equal(meterLevel({ used: 0, limit: 0 }), 'critical')
  })
})

describe('the meter colours', () => {
  const root = block(':root {')
  const fills = {
    ok: block('.quota .meter-fill {').background,
    warn: block('.quota.warn .meter-fill {').background,
    critical: block('.quota.critical .meter-fill {').background,
  }
  const text = { warn: block('.quota.warn > span {').color, critical: block('.quota.critical > span {').color }
  const track = block('.quota .meter {').background
  const variable = (ref: string | undefined, props: Record<string, string>, mode: 0 | 1) => {
    const name = /^var\((--[\w-]+)\)$/.exec(ref ?? '')?.[1] ?? assert.fail(`not a variable: ${ref}`)
    return colour(pair(props[name] as string)[mode])
  }

  it('takes each level from the colour families, not from a colour of its own', () => {
    assert.deepEqual(fills, { ok: 'var(--accent)', warn: 'var(--warn)', critical: 'var(--danger)' })
    assert.deepEqual(text, { warn: 'var(--warn)', critical: 'var(--danger)' })
  })

  for (const mode of [0, 1] as const) {
    const scheme = mode === 0 ? 'light' : 'dark'
    const page = colour(pair(root['--page'] as string)[mode])
    const bar = variable(track, root, mode)

    it(`${scheme}: the warning and error text reads at 4.5:1 on the page`, () => {
      assert.ok(ratio(variable(text.warn, root, mode), page) >= 4.5, 'warn')
      assert.ok(ratio(variable(text.critical, root, mode), page) >= 4.5, 'critical')
    })

    it(`${scheme}: the warning and error bars stand out from the track and the page at 3:1`, () => {
      for (const level of ['warn', 'critical'] as const) {
        const fill = variable(fills[level], root, mode)
        assert.ok(ratio(fill, bar) >= 3, `${level} on the track`)
        assert.ok(ratio(fill, page) >= 3, `${level} on the page`)
      }
    })

    for (const id of ACCENTS) {
      it(`${scheme}, ${id}: the bar of an unfilled mailbox stands out from the track and the page at 3:1`, () => {
        const props = id === 'blue' ? root : { ...root, ...block(`[data-accent="${id}"] {`) }
        const fill = variable(fills.ok, props, mode)
        assert.ok(ratio(fill, bar) >= 3, 'track')
        assert.ok(ratio(fill, page) >= 3, 'page')
      })
    }
  }
})
