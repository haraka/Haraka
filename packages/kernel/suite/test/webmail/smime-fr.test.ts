import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import type { JmapClient } from '../../src/webmail/jmap/client.ts'
import { decrypt, sign, verify } from '../../src/webmail/smime/cms.ts'
import { bytesOf } from '../../src/webmail/smime/mime.ts'
import { readP12 } from '../../src/webmail/smime/p12.ts'
import { smime } from '../../src/webmail/smime/smime.i18n.ts'
import { WrongPassphrase } from '../../src/webmail/smime/vault.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { memoryStorage, SmimeModel } from '../../src/webmail/state/smime.ts'
import { DAY, makeCa, makeUser, p12, type TestCa, type TestUser } from './support/pki.ts'

/** What the S/MIME code says to a person in French: the verdicts, the model's errors, the .p12 errors. */
const NB = '\u00a0'

let root: TestCa
let alice: TestUser
const content = bytesOf('Content-Type: text/plain\r\n\r\nBonjour\r\n')

before(async () => {
  root = await makeCa()
  alice = await makeUser(root, 'alice@example.test')
  await loadCatalogs('fr-CA', ['webmail-smime', 'webmail-mail-model'])
  setLocale('fr-CA')
})
after(() => setLocale('en'))

describe('a verdict is written in the language it is made in', () => {
  test('a changed message, a certificate for another address, an expired certificate', async () => {
    const der = await sign(content, { cert: alice.cert, chain: [], key: alice.key })
    const opts = { anchors: [root.cert], at: new Date(), from: ['alice@example.test'] }
    const changed = await verify(der, bytesOf('Content-Type: text/plain\r\n\r\nBonjoux\r\n'), opts)
    assert.equal(changed.reason, 'Le message a été modifié après avoir été signé')
    const other = await verify(der, content, { ...opts, from: ['bob@example.test'] })
    assert.equal(other.reason, 'Le certificat est destiné à alice@example.test, et non à la personne expéditrice')
    const old = await makeUser(root, 'old@example.test', {
      notBefore: Date.now() - 400 * DAY,
      notAfter: Date.now() - DAY,
    })
    const oldDer = await sign(content, { cert: old.cert, chain: [], key: old.key })
    const expired = await verify(oldDer, content, { ...opts, from: ['old@example.test'] })
    assert.equal(
      expired.reason,
      `Le certificat du signataire n’était pas valide le ${opts.at.toISOString().slice(0, 10)}`,
    )
  })

  test('the English text of a library failure stays in the message, flagged as English', async () => {
    const trusted = await verify(await sign(content, { cert: alice.cert, chain: [], key: alice.key }), content, {
      anchors: [],
      at: new Date(),
      from: ['alice@example.test'],
    })
    assert.equal(trusted.status, 'untrusted')
    assert.match(
      trusted.reason ?? '',
      new RegExp(`^Le certificat du signataire n’est pas approuvé \\(en anglais${NB}: .+\\)$`),
    )
  })

  test('decrypt and .p12 errors', async () => {
    const carol = await makeUser(root, 'carol@example.test')
    await assert.rejects(decrypt(bytesOf('x'), [{ cert: carol.cert, key: carol.key }]), {
      message: 'Le message chiffré est illisible',
    })
    await assert.rejects(readP12(p12(alice, [], 'right'), 'wrong'), {
      message: 'Mot de passe incorrect pour ce fichier',
    })
    await assert.rejects(readP12(bytesOf('junk'), 'x'), {
      message: 'Ce fichier n’est pas un fichier PKCS#12 (.p12 ou .pfx)',
    })
  })
})

describe('the model’s errors', () => {
  const model = () =>
    new SmimeModel({
      client: {} as JmapClient,
      storage: memoryStorage(),
      roots: async () => bytesOf(root.pem),
      iterations: 1000,
    })

  test('a wrong passphrase', async () => {
    const m = model()
    await m.importP12(p12(alice, [], 'pw'), 'pw', 'secret')
    m.lock()
    await assert.rejects(m.unlock('nope'), { message: 'Phrase de passe incorrecte' })
    assert.equal(new WrongPassphrase().message, 'Phrase de passe incorrecte')
  })

  test('no certificate to sign with, and a list of the recipients that have none', async () => {
    const m = model()
    const raw = bytesOf('Subject: x\r\n\r\n')
    await assert.rejects(m.seal(raw, { from: 'me@example.test', recipients: [], sign: true, encrypt: false }), {
      message: 'Vous n’avez aucun certificat pour me@example.test',
    })
    await assert.rejects(
      m.seal(raw, { from: 'me@example.test', recipients: ['a@x.test', 'b@x.test'], sign: false, encrypt: true }),
      {
        message: 'Aucun certificat de chiffrement pour a@x.test et b@x.test',
      },
    )
    setLocale('en')
    try {
      await assert.rejects(
        m.seal(raw, { from: 'me@example.test', recipients: ['a@x.test', 'b@x.test'], sign: false, encrypt: true }),
        {
          message: 'No certificate to encrypt to a@x.test and b@x.test',
        },
      )
    } finally {
      setLocale('fr-CA')
    }
  })
})

test('the count of trusted certificates: French writes 0 and 1 in the singular', () => {
  const fr = smime.in('fr-CA')
  const en = smime.in('en')
  assert.deepEqual(
    [0, 1, 2].map((count) => fr.t('others.trusted', { count })),
    ['Confiance accordée à 0 certificat', 'Confiance accordée à 1 certificat', 'Confiance accordée à 2 certificats'],
  )
  assert.deepEqual(
    [0, 1, 2].map((count) => en.t('others.trusted', { count })),
    ['Trusted 0 certificates', 'Trusted 1 certificate', 'Trusted 2 certificates'],
  )
})

test('the signer comes after the verdict, with a no-break space before the colon', () => {
  const fr = smime.in('fr-CA')
  assert.equal(fr.t('banner.signedBy', { signer: 'Alice <a@x.test>' }), 'Signé par Alice <a@x.test>')
  assert.equal(
    fr.t('banner.verdict', { verdict: fr.t('status.untrusted'), signer: 'Alice <a@x.test>' }),
    `Signé avec un certificat non approuvé${NB}: Alice <a@x.test>`,
  )
})

describe('what the person is shown for an S/MIME error', () => {
  test('a message already in their language is shown as it is, not as an unmapped error', () => {
    assert.equal(errorText(new WrongPassphrase()), 'Phrase de passe incorrecte')
  })
})
