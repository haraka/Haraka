import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hasRights, normalizeRights, SUPPORTED_RIGHTS } from 'haraka/core'
import * as store from '#store'
import { PER_USER_COLLECTION_FIELDS, sharingServiceRef } from '#store'
import {
  ENFORCEMENT_MATRIX,
  expandMatrix,
  type MatrixRow,
  matrixMarkdown,
} from '../../../../../conformance/sharing/matrix.ts'

describe('enforcement matrix', () => {
  it('lives in the test kit, not in the published store API', () => {
    for (const name of ['ENFORCEMENT_MATRIX', 'expandMatrix', 'matrixMarkdown'])
      assert.equal(name in store, false, name)
  })

  it('has unique ids and only rights the kind supports', () => {
    const ids = new Set<string>()
    for (const row of ENFORCEMENT_MATRIX) {
      assert.ok(!ids.has(row.id), row.id)
      ids.add(row.id)
      const kind = row.kind === 'account' ? row.template : row.kind
      if (row.kind === 'account') assert.ok(row.template || row.send, `${row.id} needs a template or send`)
      else assert.ok(row.requires || row.anyOf, `${row.id} tests nothing`)
      const letters = `${row.setup ?? ''}${row.requires}${row.anyOf ?? ''}`
      if (kind) assert.ok(hasRights(SUPPORTED_RIGHTS[kind], letters), `${row.id}: ${letters}`)
    }
  })

  it('covers every right of every kind on every protocol that serves it', () => {
    const covered = (protocol: string, kind: string) =>
      new Set(
        ENFORCEMENT_MATRIX.filter((r) => r.protocol === protocol && (r.kind === kind || r.template === kind)).flatMap(
          (r) => [...r.requires, ...(r.anyOf ?? '')],
        ),
      )
    const imap = covered('imap', 'mailbox')
    for (const r of SUPPORTED_RIGHTS.mailbox) if (r !== 'p') assert.ok(imap.has(r), `imap ${r}`)
    assert.ok(covered('sieve', 'mailbox').has('p'))
    for (const r of SUPPORTED_RIGHTS.mailbox) if (r !== 'p') assert.ok(covered('jmap', 'mailbox').has(r), `jmap ${r}`)
    for (const r of SUPPORTED_RIGHTS.calendar) assert.ok(covered('jmap', 'calendar').has(r), `jmap calendar ${r}`)
    for (const r of 'lrwitea') assert.ok(covered('jmap', 'addressbook').has(r), `jmap addressbook ${r}`)
    for (const r of SUPPORTED_RIGHTS.calendar) assert.ok(covered('dav', 'calendar').has(r), `dav calendar ${r}`)
  })

  it('expands each row into owner, grantee, missing-right, group, anyone, tenant and revocation cases', () => {
    const cases = expandMatrix()
    const of = (id: string) => cases.filter((c) => c.row.id === id)
    const select = of('imap.select')
    assert.deepEqual(
      select.map((c) => [c.actor, c.grant, c.expect]),
      [
        ['owner', null, 'allowed'],
        ['grantee', 'lr', 'allowed'],
        ['missing-r', 'l', 'NO [NOPERM]'],
        ['none', null, 'NO [NONEXISTENT]'],
        ['group', 'lr', 'allowed'],
        ['anyone', 'lr', 'allowed'],
        ['other-tenant', 'lr', 'NO [NONEXISTENT]'],
        ['revoked', 'lr', 'NO [NONEXISTENT]'],
      ],
    )
    assert.deepEqual(
      of('imap.list').find((c) => c.actor === 'missing-l'),
      { row: of('imap.list')[0]?.row, actor: 'missing-l', grant: '', send: null, expect: 'not listed' },
    )
    const rw = of('imap.select.read-write')
    assert.equal(rw.filter((c) => c.actor === 'grantee').length, 4)
    assert.equal(rw.find((c) => c.actor === 'missing-iwte')?.expect, '[READ-ONLY]')
    const send = of('jmap.submission.as')
    assert.deepEqual(
      send.map((c) => [c.actor, c.send, c.expect]),
      [
        ['owner', null, 'allowed'],
        ['grantee', 'as', 'allowed'],
        ['none', null, 'accountNotFound'],
        ['revoked', 'as', 'accountNotFound'],
      ],
    )
    assert.ok(cases.every((c) => c.grant === null || c.grant === normalizeRights(kindOf(c.row), c.grant)))
  })

  it('skips a missing letter the kind ties back in', () => {
    const row: MatrixRow = {
      id: 't',
      protocol: 'dav',
      kind: 'calendar',
      operation: 'free/busy',
      requires: '0',
      setup: 'lr',
      refused: 'x',
    }
    assert.equal(
      expandMatrix([row]).some((c) => c.actor === 'missing-0'),
      false,
    )
  })

  it('renders the Markdown table', () => {
    const md = matrixMarkdown()
    assert.equal(md.split('\n').length, ENFORCEMENT_MATRIX.length + 3)
    assert.match(md, /\| imap\.myrights \| mailbox \| MYRIGHTS \| one of lrikxa \|/)
    assert.match(md, /\| smtp\.from\.as \| account \(send\) \| .* \| send as \|/)
    assert.match(md, /\| imap\.create\.top \| account \(mailbox\) \|/)
  })
})

describe('sharing contract values', () => {
  it('exports the service ref and the per-user collection fields', () => {
    assert.equal(sharingServiceRef.id, 'store.sharing')
    assert.ok(PER_USER_COLLECTION_FIELDS.includes('color'))
  })
})

function kindOf(row: MatrixRow) {
  return row.kind === 'account' ? (row.template ?? 'mailbox') : row.kind
}
