import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  changeRights,
  checkGrant,
  effectiveRights,
  fromJmapRights,
  hasAnyRight,
  hasRights,
  imapRights,
  JMAP_RIGHTS,
  KNOWN_RIGHTS,
  minusRights,
  normalizeRights,
  PRESETS,
  type PrincipalId,
  parseRights,
  RIGHT_ORDER,
  SUPPORTED_RIGHTS,
  toJmapRights,
  unionRights,
} from '#core'

const bob = 'p-bob' as PrincipalId
const team = 'p-team' as PrincipalId

describe('rights algebra', () => {
  it('orders, unions and subtracts', () => {
    assert.equal(unionRights('rl', 'al', 'x'), 'lrxa')
    assert.equal(minusRights('lrswi', 'si'), 'lrw')
    assert.ok(hasRights('lrs', 'rl'))
    assert.ok(!hasRights('lr', 'lrs'))
    assert.ok(hasAnyRight('i', KNOWN_RIGHTS))
    assert.ok(!hasAnyRight('s0', KNOWN_RIGHTS))
  })

  it('normalises per kind with the calendar ties', () => {
    assert.equal(normalizeRights('mailbox', 'rl0'), 'lr')
    assert.equal(normalizeRights('calendar', 'lr'), 'lr0')
    assert.equal(normalizeRights('calendar', 'iwte'), 'swite12')
    assert.equal(normalizeRights('addressbook', 'lrp1'), 'lr')
  })

  it('keeps every preset and supported set canonical', () => {
    for (const [kind, presets] of Object.entries(PRESETS) as [keyof typeof PRESETS, Record<string, string>][]) {
      for (const rights of Object.values(presets)) assert.equal(normalizeRights(kind, rights), rights, rights)
      assert.equal(normalizeRights(kind, SUPPORTED_RIGHTS[kind]), SUPPORTED_RIGHTS[kind])
      assert.equal(presets.manage, SUPPORTED_RIGHTS[kind])
    }
    assert.equal(unionRights(RIGHT_ORDER), RIGHT_ORDER)
  })
})

describe('RFC 4314 text', () => {
  it('parses letters and the virtual c and d on mailboxes', () => {
    assert.equal(parseRights('mailbox', 'lrswida'), 'lrswitea')
    assert.equal(parseRights('mailbox', 'c'), 'kx')
    assert.equal(parseRights('mailbox', 'lrQ'), null)
    assert.equal(parseRights('mailbox', 'lr0'), null)
    assert.equal(parseRights('calendar', 'c'), null)
    assert.equal(parseRights('calendar', 'lr'), 'lr0')
  })

  it('applies + / - / replace modifications', () => {
    assert.equal(changeRights('mailbox', 'lr', '+cda'), 'lrkxtea')
    assert.equal(changeRights('mailbox', 'lrswi', '-si'), 'lrw')
    assert.equal(changeRights('mailbox', 'lrswi', 'l'), 'l')
    assert.equal(changeRights('mailbox', 'lr', '+q'), null)
  })

  it('adds c and d to output (RFC 4314 §2.1.1)', () => {
    assert.equal(imapRights('lrswipkxtea'), 'lrswipkxteacd')
    assert.equal(imapRights('lrk'), 'lrkc')
    assert.equal(imapRights('lre'), 'lred')
    assert.equal(imapRights('lr'), 'lr')
  })
})

describe('effective rights', () => {
  const acl = [
    { grantee: bob, rights: 'lr' },
    { grantee: team, rights: 'lrsw' },
    { grantee: 'anyone' as const, rights: 'l' },
  ]
  it('gives the owner everything the kind supports', () => {
    assert.equal(
      effectiveRights('calendar', [], { principal: bob, groups: [], isOwner: true }),
      SUPPORTED_RIGHTS.calendar,
    )
  })
  it('unions the entries for the principal, its groups and anyone', () => {
    assert.equal(effectiveRights('mailbox', acl, { principal: bob, groups: [], isOwner: false }), 'lr')
    assert.equal(effectiveRights('mailbox', acl, { principal: bob, groups: [team], isOwner: false }), 'lrsw')
    const carol = 'p-carol' as PrincipalId
    assert.equal(effectiveRights('mailbox', acl, { principal: carol, groups: [], isOwner: false }), 'l')
    assert.equal(effectiveRights('mailbox', [], { principal: carol, groups: [], isOwner: false }), '')
  })
})

describe('files rights', () => {
  it('supports six letters and drops the rest', () => {
    assert.equal(SUPPORTED_RIGHTS.files, 'lrwixa')
    assert.equal(normalizeRights('files', 'lrswipkxtea012'), 'lrwixa')
    assert.equal(parseRights('files', 'lrk'), null)
  })

  it('reveals a node through any known right except w alone', () => {
    for (const letter of 'lrixa') assert.ok(hasAnyRight(letter, KNOWN_RIGHTS), letter)
    assert.equal(hasAnyRight('w', KNOWN_RIGHTS), false)
  })

  it('gives the owner every letter and unions matching entries', () => {
    const subject = { principal: bob, groups: [team], isOwner: false }
    assert.equal(effectiveRights('files', [], { ...subject, isOwner: true }), 'lrwixa')
    assert.equal(
      effectiveRights(
        'files',
        [
          { grantee: bob, rights: 'lr' },
          { grantee: team, rights: 'i' },
          { grantee: 'anyone', rights: 'x' },
        ],
        subject,
      ),
      'lrix',
    )
  })
})

describe('who may grant', () => {
  it('lets the owner do anything', () => {
    assert.deepEqual(checkGrant('', true, '', 'lrswipkxtea'), { ok: true })
  })
  it('needs a, and only rights the granter holds may be added', () => {
    assert.deepEqual(checkGrant('lrs', false, '', 'lr'), { ok: false, missing: 'a' })
    assert.deepEqual(checkGrant('lra', false, '', 'lr'), { ok: true })
    assert.deepEqual(checkGrant('lra', false, '', 'lrsw'), { ok: false, missing: 'sw' })
    assert.deepEqual(checkGrant('lra', false, 'lrsw', 'lrswl'), { ok: true })
    assert.deepEqual(checkGrant('la', false, 'lrsw', ''), { ok: true })
  })
})

describe('JMAP rights', () => {
  it('maps letters to every RFC rights object', () => {
    assert.deepEqual(toJmapRights('mailbox', 'lrs'), {
      mayReadItems: true,
      mayAddItems: false,
      mayRemoveItems: false,
      maySetSeen: true,
      maySetKeywords: false,
      mayCreateChild: false,
      mayRename: false,
      mayDelete: false,
      maySubmit: false,
      mayShare: false,
    })
    assert.equal(toJmapRights('calendar', PRESETS.calendar.write).mayWriteAll, true)
    assert.equal(toJmapRights('calendar', PRESETS.calendar.write).mayShare, false)
    assert.deepEqual(toJmapRights('addressbook', 'lr'), {
      mayRead: true,
      mayWrite: false,
      mayShare: false,
      mayDelete: false,
    })
  })

  it('maps FileNodeRights (draft-ietf-jmap-filenode-22 §3.1.2)', () => {
    assert.deepEqual(toJmapRights('files', PRESETS.files.write), {
      mayRead: true,
      mayAddChildren: true,
      mayRename: true,
      mayDelete: true,
      mayModifyContent: true,
      mayShare: false,
    })
    assert.equal(toJmapRights('files', 'l').mayRead, false)
    assert.equal(fromJmapRights('files', { mayRename: true, mayDelete: false }), '')
    assert.equal(fromJmapRights('files', { mayRename: true, mayDelete: true, mayShare: true }), 'xa')
  })

  it('maps rights objects back conservatively', () => {
    assert.equal(fromJmapRights('mailbox', { mayReadItems: true, mayRename: true, mayDelete: false }), 'lr')
    assert.equal(fromJmapRights('mailbox', { mayRename: true, mayDelete: true, mayShare: true }), 'xa')
    assert.equal(fromJmapRights('calendar', { mayReadItems: true }), 'lr0')
    assert.equal(fromJmapRights('calendar', { mayWriteAll: true, mayReadItems: true }), 'lrswite012')
    assert.equal(fromJmapRights('addressbook', {}), '')
  })

  it('round-trips every preset; k on a collection is account-level (mayCreateCalendar), not in shareWith', () => {
    for (const kind of ['mailbox', 'calendar', 'addressbook', 'files'] as const)
      for (const rights of Object.values(PRESETS[kind])) {
        const expected = kind === 'mailbox' ? rights : minusRights(rights, 'k')
        assert.equal(fromJmapRights(kind, toJmapRights(kind, rights)), expected, `${kind} ${rights}`)
      }
  })

  it('names only supported letters', () => {
    for (const kind of ['mailbox', 'calendar', 'addressbook', 'files'] as const)
      for (const letters of Object.values(JMAP_RIGHTS[kind])) assert.ok(hasRights(SUPPORTED_RIGHTS[kind], letters))
  })
})
