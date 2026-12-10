import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  dkimAligned,
  mayReply,
  SENDER_AUTH_NOTE,
  type SenderAuth,
  senderAuth,
  senderVerified,
  unverifiedReason,
} from '@haraka/queue'

const note = (verified: boolean, spf: string | null = 'softfail'): Record<string, SenderAuth> => ({
  [SENDER_AUTH_NOTE]: { verified, by: verified ? 'spf' : null, spf },
})
const fromSmtp = { origin: { session: null, txn: null, remoteIp: '192.0.2.1', auth: null } }
const local = { origin: { session: null, txn: null, remoteIp: null, auth: null } }

describe('sender verification', () => {
  it('authenticated, relaying, SPF pass and aligned DKIM pass verify; nothing else does', () => {
    const base = { authenticated: false, relaying: false, mailFrom: 'a@mail.src.test', spf: 'softfail', dkimPass: [] }
    assert.deepEqual(senderAuth({ ...base, authenticated: true }), { verified: true, by: 'auth', spf: 'softfail' })
    assert.equal(senderAuth({ ...base, relaying: true }).by, 'relay')
    assert.equal(senderAuth({ ...base, spf: 'pass' }).by, 'spf')
    assert.equal(senderAuth({ ...base, dkimPass: ['src.test'] }).by, 'dkim')
    assert.equal(senderAuth({ ...base, dkimPass: ['other.test', 'x.mail.src.test'] }).verified, false)
    assert.equal(senderAuth({ ...base, mailFrom: '', dkimPass: [''] }).verified, false)
    assert.deepEqual(senderAuth({ ...base, spf: null }), { verified: false, by: null, spf: null })
  })

  it('DKIM aligns with the same domain or a parent, never a child or a sibling', () => {
    assert.equal(dkimAligned('Src.Test.', 'src.test'), true)
    assert.equal(dkimAligned('src.test', 'mail.src.test'), true)
    assert.equal(dkimAligned('mail.src.test', 'src.test'), false)
    assert.equal(dkimAligned('evilsrc.test', 'src.test'), false)
    assert.equal(dkimAligned('', 'src.test'), false)
  })

  it('reads the note, else trusts authenticated and locally made mail only', () => {
    assert.equal(senderVerified({ notes: note(true), ...fromSmtp }), true)
    assert.equal(senderVerified({ notes: note(false), ...local }), false)
    assert.equal(senderVerified({ notes: { [SENDER_AUTH_NOTE]: 'yes' }, ...fromSmtp }), false)
    assert.equal(senderVerified({ notes: {}, ...local }), true)
    assert.equal(senderVerified({ notes: {}, ...fromSmtp }), false)
    const auth = { ...fromSmtp.origin, auth: { username: 'u' } } as never
    assert.equal(senderVerified({ notes: {}, origin: auth }), true)
    assert.equal(mayReply({ notes: note(false), ...local }, 'send'), true)
    assert.equal(mayReply({ notes: note(false), ...local }, 'drop'), false)
    assert.match(unverifiedReason({ notes: note(false, 'fail') }), /spf=fail/)
    assert.match(unverifiedReason({ notes: {} }), /spf=none/)
  })
})
