import assert from 'node:assert/strict'
import { afterEach, before, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { DescribedError, JmapError } from '../../src/webmail/jmap/client.ts'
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

  test('shows the description of a refusal that names its reason, not the sentence for its type', () => {
    assert.equal(errorText(new DescribedError('overQuota', 'at most 64 scripts')), 'at most 64 scripts')
    assert.equal(
      errorText(new JmapError('overQuota', 'at most 64 scripts')),
      'Not enough storage. Delete messages or empty the Trash.',
    )
    setLocale('fr-CA')
    assert.equal(
      errorText(new DescribedError('forbidden', 'not allowed here')),
      'Une erreur est survenue (not allowed here)',
    )
  })

  test('wraps an error nobody wrote for a person', () => {
    setLocale('fr-CA')
    assert.match(errorText(new Error('boom')), /boom/)
    assert.notEqual(errorText(new Error('boom')), 'boom')
  })
})
