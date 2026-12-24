import assert from 'node:assert/strict'
import { afterEach, before, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { DecryptError } from '../../src/webmail/smime/cms.ts'
import { P12Error } from '../../src/webmail/smime/p12.ts'
import { errorText } from '../../src/webmail/state/mail.ts'

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-mail-model', 'webmail-smime']), [])
})
afterEach(() => setLocale('en'))

describe('errorText', () => {
  test('shows an error whose message is already catalog text, in any language, as it is', () => {
    setLocale('fr-CA')
    assert.equal(errorText(new P12Error('Mot de passe incorrect.')), 'Mot de passe incorrect.')
    assert.equal(errorText(new DecryptError('Impossible de déchiffrer.')), 'Impossible de déchiffrer.')
  })

  test('wraps an error nobody wrote for a person', () => {
    setLocale('fr-CA')
    assert.match(errorText(new Error('boom')), /boom/)
    assert.notEqual(errorText(new Error('boom')), 'boom')
  })
})
