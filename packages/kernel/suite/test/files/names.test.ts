import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  foldName,
  isScratchName,
  isTransientName,
  MAX_DEPTH,
  MAX_NAME_BYTES,
  MAX_PATH_BYTES,
  nameBytes,
  normalizeName,
  numberedName,
  validateName,
  validatePath,
} from '#files'

describe('normalizeName and foldName', () => {
  it('composes decomposed names (Finder sends NFD)', () => {
    assert.equal(normalizeName('u\u0308'), '\u00fc')
    assert.equal(normalizeName('\u1112\u1161\u11ab'), '\ud55c')
  })

  const same: [string, string][] = [
    ['Foo', 'foo'],
    ['Straße', 'STRASSE'],
    ['ſ', 's'],
    ['ΟΔΟΣ', 'οδος'],
    ['οδοσ', 'οδος'],
    ['u\u0308', '\u00dc'],
    ['\u1112\u1161\u11ab', '\ud55c'],
  ]
  for (const [a, b] of same)
    it(`folds ${JSON.stringify(a)} and ${JSON.stringify(b)} to one key`, () => {
      assert.equal(foldName(a), foldName(b))
    })

  it('keeps different names apart', () => {
    assert.notEqual(foldName('a'), foldName('b'))
    assert.notEqual(foldName('İ'), foldName('i'))
  })
})

describe('validateName', () => {
  const refused: [string, string, ReturnType<typeof validateName>][] = [
    ['empty', '', 'empty-or-dot'],
    ['dot', '.', 'empty-or-dot'],
    ['dot dot', '..', 'empty-or-dot'],
    ['slash', 'a/b', 'forbidden-character'],
    ['backslash', 'a\\b', 'forbidden-character'],
    ['colon', 'a:b', 'forbidden-character'],
    ['star', 'a*', 'forbidden-character'],
    ['question mark', 'a?', 'forbidden-character'],
    ['quote', 'a"b', 'forbidden-character'],
    ['angle brackets', '<a>', 'forbidden-character'],
    ['pipe', 'a|b', 'forbidden-character'],
    ['NUL', 'a\u0000b', 'control-character'],
    ['tab', 'a\tb', 'control-character'],
    ['DEL', 'a\u007fb', 'control-character'],
    ['C1 control', 'a\u0085b', 'control-character'],
    ['byte order mark', 'a\ufeffb', 'control-character'],
    ['line separator', 'a\u2028b', 'control-character'],
    ['paragraph separator', 'a\u2029b', 'control-character'],
    ['lone surrogate', 'a\ud800b', 'ill-formed'],
    ['U+FFFE', 'a\ufffeb', 'ill-formed'],
    ['U+FFFF', 'a\uffffb', 'ill-formed'],
    ['decomposed', 'u\u0308', 'not-nfc'],
    ['trailing dot', 'a.', 'trailing-dot-or-space'],
    ['trailing space', 'a ', 'trailing-dot-or-space'],
    ['too long', 'a'.repeat(MAX_NAME_BYTES + 1), 'too-long'],
    ['too long in bytes', 'ü'.repeat(MAX_NAME_BYTES / 2 + 1), 'too-long'],
  ]
  for (const [what, name, problem] of refused)
    it(`refuses ${what}`, () => {
      assert.equal(validateName(name), problem)
    })

  const accepted = [
    'report.docx',
    '.hidden',
    'a b',
    'ü',
    '日本語',
    'CON',
    'NUL.txt',
    '~$lock',
    'a'.repeat(MAX_NAME_BYTES),
    '😀',
  ]
  for (const name of accepted)
    it(`accepts ${JSON.stringify(name)}`, () => {
      assert.equal(validateName(name), null)
    })

  it('accepts exactly the longest name in bytes', () => {
    assert.equal(validateName(`${'ü'.repeat((MAX_NAME_BYTES - 1) / 2)}a`), null)
  })

  it('keeps Trash and Shared with me for the store at the top level only', () => {
    assert.equal(validateName('Trash', { topLevel: true }), 'reserved')
    assert.equal(validateName('trash', { topLevel: true }), 'reserved')
    assert.equal(validateName('SHARED WITH ME', { topLevel: true }), 'reserved')
    assert.equal(validateName('Trash'), null)
    assert.equal(validateName('Shared with me'), null)
    assert.equal(validateName('Trash2', { topLevel: true }), null)
  })

  it('counts bytes, not characters', () => {
    assert.equal(nameBytes('a'), 1)
    assert.equal(nameBytes('ü'), 2)
    assert.equal(nameBytes('日'), 3)
    assert.equal(nameBytes('😀'), 4)
  })
})

describe('validatePath', () => {
  it('allows MAX_DEPTH names, so the deepest node has MAX_DEPTH - 1 ancestors', () => {
    assert.equal(validatePath(Array(MAX_DEPTH).fill('a')), null)
    assert.equal(validatePath(Array(MAX_DEPTH + 1).fill('a')), 'too-deep')
  })

  it('bounds the bytes of the names and their separators', () => {
    const name = 'a'.repeat(250)
    const edge = 'a'.repeat(MAX_PATH_BYTES - 250 * 4 - 4)
    assert.equal(validatePath([name, name, name, name, edge]), null)
    assert.equal(validatePath([name, name, name, name, `${edge}a`]), 'path-too-long')
  })

  it('accepts the empty path', () => {
    assert.equal(validatePath([]), null)
  })
})

describe('isTransientName', () => {
  for (const name of [
    '.DS_Store',
    '._photo.jpg',
    'Thumbs.db',
    'desktop.ini',
    '~$report.docx',
    '.~lock.sheet.ods#',
    'x.tmp',
    'x.swp',
  ])
    it(`${name} is debris`, () => assert.equal(isTransientName(name), true))
  for (const name of ['photo.jpg', '.bashrc', 'report.docx', '~report.docx', '.~lock.sheet.ods', 'tmp', 'a.tmpl'])
    it(`${name} is a real name`, () => assert.equal(isTransientName(name), false))
})

describe('isScratchName', () => {
  for (const name of [
    '.DS_Store',
    '.ds_store',
    '._photo.jpg',
    '._',
    'Thumbs.db',
    'THUMBS.DB',
    'desktop.ini',
    '.Spotlight-V100',
    '.Trashes',
    '.fseventsd',
    '.TemporaryItems',
    '.apdisk',
    '.metadata_never_index',
  ])
    it(`${name} is clutter`, () => assert.equal(isScratchName(name), true))
  for (const name of [
    'photo.jpg',
    '.bashrc',
    '_photo',
    '.DS_Store.bak',
    '~$report.docx',
    '.~lock.sheet.ods#',
    'x.tmp',
    'x.swp',
    'mach_kernel',
  ])
    it(`${name} is a real name`, () => assert.equal(isScratchName(name), false))
})

describe('numberedName', () => {
  const file = { directory: false }
  it('numbers before the extension', () => {
    assert.equal(numberedName('a.txt', 2, file), 'a (2).txt')
    assert.equal(numberedName('archive.tar.gz', 3, file), 'archive.tar (3).gz')
  })

  it('treats a leading dot, a missing dot and a directory as all stem', () => {
    assert.equal(numberedName('.bashrc', 2, file), '.bashrc (2)')
    assert.equal(numberedName('notes', 2, file), 'notes (2)')
    assert.equal(numberedName('v1.2', 2, { directory: true }), 'v1.2 (2)')
  })

  it('cuts the stem so the name still validates', () => {
    for (const name of [`${'a'.repeat(300)}.txt`, `${'日'.repeat(100)}.md`, `${'😀'.repeat(60)}`]) {
      const long = name.slice(0, 250)
      const next = numberedName(long, 12, file)
      assert.equal(validateName(next), null, next)
      assert.match(next, / \(12\)/)
    }
    assert.equal(numberedName(`${'a'.repeat(MAX_NAME_BYTES - 4)}.txt`, 2, file).endsWith(' (2).txt'), true)
  })

  it('folds an extension that leaves no room for a stem into the stem', () => {
    const name = `a.${'x'.repeat(MAX_NAME_BYTES - 2)}`
    const next = numberedName(name, 2, file)
    assert.equal(validateName(next), null)
    assert.ok(next.endsWith(' (2)'))
  })
})
