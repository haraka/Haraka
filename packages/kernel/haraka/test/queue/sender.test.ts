import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  dkimAligned,
  fromAligned,
  mayReply,
  SENDER_AUTH_NOTE,
  type SenderAuth,
  senderAuth,
  senderVerified,
  unverifiedReason,
} from '#queue'

const note = (verified: boolean, spf: string | null = 'softfail'): Record<string, SenderAuth> => ({
  [SENDER_AUTH_NOTE]: { verified, by: verified ? 'spf' : null, spf },
})
const fromSmtp = { origin: { session: null, txn: null, remoteIp: '192.0.2.1', auth: null } }
const local = { origin: { session: null, txn: null, remoteIp: null, auth: null } }

describe('sender verification', () => {
  it('authenticated, relaying, SPF pass and aligned DKIM pass verify; nothing else does', () => {
    const base = { authenticated: false, relaying: false, mailFrom: 'a@mail.src.test', spf: 'softfail', dkimPass: [] }
    assert.deepEqual(senderAuth({ ...base, authenticated: true }), {
      verified: true,
      by: 'auth',
      spf: 'softfail',
      dkim: [],
    })
    assert.equal(senderAuth({ ...base, relaying: true }).by, 'relay')
    assert.equal(senderAuth({ ...base, spf: 'pass' }).by, 'spf')
    assert.equal(senderAuth({ ...base, dkimPass: ['src.test'] }).by, 'dkim')
    assert.equal(senderAuth({ ...base, dkimPass: ['other.test', 'x.mail.src.test'] }).verified, false)
    assert.equal(senderAuth({ ...base, mailFrom: '', dkimPass: [''] }).verified, false)
    assert.deepEqual(senderAuth({ ...base, spf: null }), { verified: false, by: null, spf: null, dkim: [] })
    assert.deepEqual(senderAuth({ ...base, dkimPass: ['x.test'] }).dkim, ['x.test'])
  })

  it('DKIM aligns with the same domain or a parent, never a child or a sibling', () => {
    assert.equal(dkimAligned('Src.Test.', 'src.test'), true)
    assert.equal(dkimAligned('src.test', 'mail.src.test'), true)
    assert.equal(dkimAligned('mail.src.test', 'src.test'), false)
    assert.equal(dkimAligned('evilsrc.test', 'src.test'), false)
    assert.equal(dkimAligned('', 'src.test'), false)
  })

  it('a From aligns with an SPF-passed envelope sender or a passing DKIM domain of the same Organizational Domain', async () => {
    const item = (mailFrom: string, auth: SenderAuth | string) => ({
      notes: { [SENDER_AUTH_NOTE]: auth },
      mailFrom: { host: mailFrom.split('@')[1] ?? null } as never,
    })
    const spfPass: SenderAuth = { verified: true, by: 'spf', spf: 'pass' }
    assert.equal(await fromAligned(item('b@bounce.example.com', spfPass), 'a@Mail.Example.Com.'), true)
    assert.equal(await fromAligned(item('b@bounce.example.com', spfPass), 'a@example.net'), false)
    assert.equal(await fromAligned(item('b@example.com', { ...spfPass, spf: 'softfail' }), 'a@example.com'), false)
    assert.equal(await fromAligned(item('', spfPass), 'a@example.com'), false)
    const dkim: SenderAuth = { verified: true, by: 'dkim', spf: 'fail', dkim: ['', 'example.net', 'mail.example.com'] }
    assert.equal(await fromAligned(item('b@esp.example.org', dkim), 'a@example.com'), true)
    // relaxed alignment stops at the public suffix
    assert.equal(await fromAligned(item('b@esp.example.org', { ...dkim, dkim: ['co.uk'] }), 'a@example.co.uk'), false)
    assert.equal(await fromAligned(item('b@corp.local', spfPass), 'a@corp.local'), true)
    assert.equal(await fromAligned(item('b@example.com', spfPass), 'no-domain'), false)
    assert.equal(await fromAligned(item('b@example.com', 'pass'), 'a@example.com'), false)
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
