import assert from 'node:assert/strict'
import { afterEach, before, describe, test } from 'node:test'
import { loadCatalogs, setLocale } from 'haraka/i18n'
import { fileErrorText, kindOf, shareRoots, validateName } from '../../src/webmail/files.ts'
import type { FileNode } from '../../src/webmail/jmap/types.ts'
import '../../src/webmail/files.i18n.ts'

const NB = '\u00a0'
const limits = { maxSizeFileNodeName: 20, forbiddenNameChars: '*' }

before(async () => {
  assert.deepEqual(await loadCatalogs('fr-CA', ['webmail-files']), [])
})
afterEach(() => setLocale('en'))

describe('the Files helpers in French', () => {
  test('a name refused says why in French, with the character in guillemets', () => {
    setLocale('fr-CA')
    const why = (raw: string) => {
      const r = validateName(raw, limits)
      return r.ok ? null : r.reason
    }
    assert.equal(why(' '), 'Un nom ne peut pas être vide.')
    assert.equal(why('a*b'), `Un nom ne peut pas contenir «${NB}*${NB}».`)
    assert.equal(why('a/b'), `Un nom ne peut pas contenir «${NB}/${NB}».`)
    assert.equal(why('a.'), 'Un nom ne peut pas se terminer par un point ou une espace.')
    assert.equal(why('x'.repeat(21)), 'Ce nom est trop long.')
    setLocale('en')
    assert.equal(why('a*b'), 'A name cannot contain “*”.')
  })

  test('the kind of a file is named in the language on screen', () => {
    setLocale('fr-CA')
    assert.equal(kindOf('a.pdf', null).label, 'Document PDF')
    assert.equal(kindOf('a.xlsx', null).label, 'Feuille de calcul')
    assert.equal(kindOf('x', 'video/mp4').label, 'Vidéo')
    assert.equal(kindOf('x', null).label, 'Fichier')
    assert.deepEqual(kindOf('Projets', null, true), { label: 'Dossier', icon: 'folder' })
  })

  test('a refusal is one sentence per case, with the name inside it or without a name', () => {
    setLocale('fr-CA')
    const text = (type: string, name?: string, extra: object = {}) =>
      fileErrorText({ type, ...extra }, name === undefined ? {} : { name })
    assert.equal(text('alreadyExists', 'a.txt'), `Un fichier nommé «${NB}a.txt${NB}» existe déjà ici.`)
    assert.equal(text('alreadyExists'), 'Un élément portant ce nom existe déjà ici.')
    assert.equal(text('forbidden'), 'Vous n’avez pas le droit de faire cela avec cet élément.')
    assert.equal(text('notFound', 'a.txt'), `L’élément «${NB}a.txt${NB}» n’existe plus.`)
    assert.equal(text('willDestroy'), 'Cet élément n’existe plus.')
    assert.equal(text('serverUnavailable'), 'Le serveur est occupé. Réessayez.')
    assert.equal(text('network'), 'Impossible de joindre le serveur')
    assert.equal(text('blobNotFound'), 'Le téléversement du fichier a expiré. Téléversez-le de nouveau.')
  })

  test('the server’s English text follows the French sentence in parentheses', () => {
    setLocale('fr-CA')
    const props = (properties: string[], description?: string) => ({ properties, description })
    assert.equal(
      fileErrorText({ type: 'invalidProperties', ...props(['name'], 'Reserved name') }, { name: 'Trash' }),
      `Le nom «${NB}Trash${NB}» ne peut pas être utilisé. (Reserved name)`,
    )
    assert.equal(
      fileErrorText({ type: 'invalidProperties', ...props(['name']) }, { name: 'Trash' }),
      `Le nom «${NB}Trash${NB}» ne peut pas être utilisé.`,
    )
    assert.equal(
      fileErrorText({ type: 'serverFail', description: 'disk on fire' }, {}),
      'Impossible de terminer l’opération. (disk on fire)',
    )
    setLocale('en')
    assert.equal(fileErrorText({ type: 'serverFail', description: 'disk on fire' }, {}), 'disk on fire')
    assert.equal(
      fileErrorText({ type: 'invalidProperties', ...props(['name'], 'Reserved name') }, { name: 'Trash' }),
      '“Trash” cannot be used as a name. Reserved name',
    )
  })

  test('shared folders sort with the collation of the language on screen', () => {
    const dir = (id: string, name: string): FileNode =>
      ({ id, name, '@type': 'Directory', parentId: null, myRights: { mayRead: true } }) as unknown as FileNode
    const names = () => shareRoots([dir('1', 'coté'), dir('2', 'côte'), dir('3', 'cote')]).map((n) => n.name)
    setLocale('en')
    assert.deepEqual(names(), ['cote', 'coté', 'côte'])
    setLocale('fr-CA')
    assert.deepEqual(names(), ['cote', 'côte', 'coté'])
  })
})

describe('the English wording of every refusal stays as it was', () => {
  const named = (type: string, extra: object = {}) => fileErrorText({ type, ...extra }, { name: 'x.txt' })
  const bare = (type: string, extra: object = {}) => fileErrorText({ type, ...extra }, {})

  test('named and unnamed', () => {
    const table: [string, object, string, string][] = [
      ['alreadyExists', {}, 'A file named “x.txt” already exists here.', 'An item with that name already exists here.'],
      [
        'forbidden',
        {},
        'You are not allowed to do that with “x.txt”.',
        'You are not allowed to do that with this item.',
      ],
      [
        'overQuota',
        {},
        'Not enough storage for “x.txt”. Delete files or empty the Trash.',
        'Not enough storage for this item. Delete files or empty the Trash.',
      ],
      ['tooLarge', {}, '“x.txt” is too large for this server.', 'This item is too large for this server.'],
      [
        'invalidProperties',
        { properties: ['name'] },
        '“x.txt” cannot be used as a name.',
        'This item cannot be used as a name.',
      ],
      ['invalidProperties', { properties: ['parentId'] }, '“x.txt” cannot go there.', 'This item cannot go there.'],
      ['nodeHasChildren', {}, '“x.txt” is not empty.', 'This item is not empty.'],
      [
        'blobNotFound',
        {},
        'The upload of “x.txt” expired. Upload it again.',
        'The upload of the file expired. Upload it again.',
      ],
      ['notFound', {}, '“x.txt” no longer exists.', 'This item no longer exists.'],
    ]
    for (const [type, extra, withName, without] of table) {
      assert.equal(named(type, extra), withName, type)
      assert.equal(bare(type, extra), without, type)
    }
    assert.equal(bare('serverUnavailable'), 'The server is busy. Try again.')
    assert.equal(bare('network'), 'Cannot reach the server')
    assert.equal(bare('invalidProperties', { properties: ['other'], description: 'why' }), 'why')
    assert.equal(
      bare('invalidProperties', { properties: ['name'], description: 'why' }),
      'This item cannot be used as a name. why',
    )
  })
})
