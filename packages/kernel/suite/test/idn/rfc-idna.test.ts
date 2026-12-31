import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { type Bed, startBed } from './support/bed.ts'

/** RFC 5891 / 5892 / 5893 at the admin API: which names can become domains. */

let bed: Bed
before(async () => {
  bed = await startBed()
})
after(async () => {
  await bed.close()
})

const put = (name: string) =>
  bed.operator.raw('PUT', `/directory/domains/${encodeURIComponent(name)}`, { tenant: null, kind: 'local' })

describe('N1: IDNA2008 domain names', () => {
  it('stores a name with a contextual character that its rule allows, as the A-label', async () => {
    const res = await put('Col·legi.example')
    const text = await res.text()
    assert.equal(res.status, 200, text)
    const { name } = JSON.parse(text) as { name: string }
    assert.match(name, /^xn--[a-z0-9-]+\.example$/)
    assert.equal(((await (await put('col·legi.EXAMPLE')).json()) as { name: string }).name, name)
  })

  it('stores a Persian name with a zero-width non-joiner', async () => {
    const res = await put('می‌خواهم.example')
    assert.equal(res.status, 200, await res.text())
  })

  it('refuses a contextual character outside its rule, naming the character', async () => {
    const res = await put('a·b.example')
    assert.equal(res.status, 400)
    assert.match(((await res.json()) as { detail: string }).detail, /U\+00B7/)
  })

  it('refuses a label with hyphens in its third and fourth positions', async () => {
    const res = await put('ab--c.example')
    assert.equal(res.status, 400)
    assert.match(((await res.json()) as { detail: string }).detail, /third and fourth/)
  })

  it('refuses a name with a right-to-left label and a label that breaks the Bidi rule', async () => {
    const res = await put('مثال.1com')
    assert.equal(res.status, 400)
    // Node 26's own UTS 46 check refuses this name before ours, with the generic message
    assert.match(
      ((await res.json()) as { detail: string }).detail,
      /RFC 5893|not a valid internationalized domain name/,
    )
  })
})
