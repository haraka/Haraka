import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { addressSpellings, textQuery } from '#store'

const A = 'xn--bcher-kva.example'
const U = 'bücher.example'

describe('address search spellings', () => {
  it('give an IDN domain in the A-label, the U-label and both normal forms, the given one first', () => {
    for (const given of [A, U, 'BÜCHER.example', 'bu\u0308cher.example']) {
      const all = addressSpellings(given)
      assert.equal(all[0], given)
      for (const form of [A, U, 'bu\u0308cher.example']) assert.ok(all.includes(form), `${given} lacks ${form}`)
    }
  })

  it('keep the local part and cut at the last @', () => {
    const all = addressSpellings(`jürgen@${A}`)
    assert.equal(all[0], `jürgen@${A}`)
    assert.ok(all.includes(`jürgen@${U}`))
    assert.ok(addressSpellings(`a@b@${U}`).includes(`a@b@${A}`))
  })

  it('give a value without a whole domain name only its normal forms', () => {
    assert.deepEqual(addressSpellings('anna'), ['anna'])
    assert.deepEqual(addressSpellings(''), [''])
    assert.deepEqual(addressSpellings('bücher'), ['bücher', 'bu\u0308cher'])
  })

  it('turn an address field into one query per spelling and any other field into one leaf', () => {
    assert.deepEqual(textQuery('subject', U), { key: 'text', field: 'subject', value: U })
    assert.deepEqual(textQuery('from', 'anna'), { key: 'text', field: 'from', value: 'anna' })
    const q = textQuery('to', U)
    assert.ok('op' in q && q.op === 'or' && q.of.some((l) => 'value' in l && l.value === A))
  })
})
