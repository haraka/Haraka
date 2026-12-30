import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import { check } from 'recheck'
import type { Catalog } from '../../packages/kernel/haraka/src/i18n/index.ts'
import {
  type BannedEntry,
  bannedHits,
  checkCatalogs,
  type Context,
  checkNamespace,
  fold,
  GLOSSARY_COLUMNS,
  type GlossaryRow,
  loadBanned,
  loadGlossary,
  loadRegistered,
  loadReview,
  parseCsv,
  parseGlossary,
  reviewProblems,
  usedStrings,
} from '../../tools/i18n/catalog.ts'
import { tmpDir, writeTree } from '../support/tmp.ts'

const ROOT = path.join(import.meta.dirname, '../..')
const NB = '\u00a0'

const banned: BannedEntry[] = [
  {
    id: 'fr.anglicism.email',
    pattern: '(?<!\\p{L})e-?mails?(?!\\p{L})',
    flags: 'iu',
    use: 'courriel',
    reason: 'OQLF',
    allow: ['e-mail du serveur'],
  },
]

const glossary: GlossaryRow[] = [
  { en: 'junk', fr: 'pourriel', forbidden: ['spam', 'indésirable'], partOfSpeech: 'noun', note: '', source: 'test' },
]

const used = (...keys: string[]): Context => ({ banned, glossary, used: new Set(keys) })

const en = {
  save: 'Save',
  greet: 'Hello, {name}',
  files: { one: '{count} file', other: '{count} files' },
}
const fr = {
  save: 'Enregistrer',
  greet: 'Bonjour, {name}',
  files: { one: '{count} fichier', other: '{count} fichiers' },
}
const all = used('save', 'greet', 'files')
const run = (french: Catalog | undefined, english: Catalog = en, ctx: Context = all, dynamicPrefixes: string[] = []) =>
  checkNamespace({ name: 'fx', en: english, fr: french, dynamicPrefixes }, ctx)

describe('the completeness check on fixture namespaces', () => {
  it('passes a complete catalog', () => {
    assert.deepEqual(run(fr), [])
  })

  it('needs a fr-CA catalog', () => {
    assert.deepEqual(run(undefined), ['fx: no fr-CA catalog registered'])
  })

  it('finds a missing key and an extra one', () => {
    const { greet: _, ...rest } = fr
    assert.deepEqual(run({ ...rest, bonus: 'Plus' }), [
      'fx: greet: missing in fr-CA',
      'fx: bonus: in fr-CA but not in en',
    ])
  })

  it('finds a plain message where English has a plural one, and the reverse', () => {
    assert.deepEqual(run({ ...fr, files: '{count} fichiers' }), [
      'fx: files: fr-CA is not the same kind of message as en (plain or plural)',
    ])
    assert.deepEqual(run({ ...fr, save: { one: 'a', other: 'b' } }), [
      'fx: save: fr-CA is not the same kind of message as en (plain or plural)',
    ])
  })

  it('finds an incomplete plural, in either language', () => {
    assert.deepEqual(run({ ...fr, files: { other: '{count} fichiers' } } as unknown as Catalog), [
      'fx: files: fr-CA has no one form',
    ])
    assert.deepEqual(run({ ...fr, files: { one: '{count} fichier', other: '' } }), [
      'fx: files: fr-CA has no other form',
      'fx: files: empty text',
    ])
    assert.deepEqual(run(fr, { ...en, files: { one: '{count} file' } } as unknown as Catalog, all), [
      'fx: files: en has no other form',
    ])
  })

  it('finds a placeholder that is renamed, dropped or added', () => {
    assert.deepEqual(run({ ...fr, greet: 'Bonjour, {nom}' }), [
      'fx: greet: placeholders differ: en {name}, fr-CA {nom}',
    ])
    assert.deepEqual(run({ ...fr, greet: 'Bonjour' }), ['fx: greet: placeholders differ: en {name}, fr-CA {}'])
    assert.deepEqual(run({ ...fr, files: { one: '{count} fichier', other: '{count} fichiers de {who}' } }), [
      'fx: files: placeholders differ: en {count}, fr-CA {count, who}',
    ])
    assert.deepEqual(run({ ...fr, greet: '{name}, bonjour' }), [])
  })

  it('finds fr-CA typography mistakes', () => {
    const problems = (text: string) => run({ ...fr, save: text }).map((p) => p.replace('fx: save: ', ''))
    assert.deepEqual(problems("L'objet"), ["use ’, not '"])
    assert.deepEqual(problems('Objet : réunion'), ['a no-break space goes before :, not a plain one'])
    assert.deepEqual(problems('Objet: réunion'), ['a no-break space goes before :'])
    assert.deepEqual(problems('Objet:'), ['a no-break space goes before :'])
    assert.deepEqual(problems(`Objet${NB}: réunion`), [])
    assert.deepEqual(problems('Heure 9:00'), [])
    assert.deepEqual(problems('Voir https://x.test'), [])
    assert.deepEqual(problems('Attendre...'), ['use … for an ellipsis'])
    assert.deepEqual(problems('Attendre…'), [])
    assert.deepEqual(problems('Vraiment ?'), ['no space before ?'])
    assert.deepEqual(problems(`Vraiment${NB}!`), ['no space before !'])
    assert.deepEqual(problems('Vraiment ; non'), ['no space before ;'])
    assert.deepEqual(problems('Vraiment?'), [])
    assert.deepEqual(problems('Dossier « Reçus »'), ['a no-break space goes after «', 'a no-break space goes before »'])
    assert.deepEqual(problems(`Dossier «${NB}Reçus${NB}»`), [])
    assert.deepEqual(problems('Dossier "Reçus"'), ['use « » for quotation marks'])
    assert.deepEqual(problems('Dossier “Reçus”'), ['use « » for quotation marks'])
    assert.deepEqual(problems('12 %'), ['a no-break space goes before %'])
    assert.deepEqual(problems('12%'), ['a no-break space goes before %'])
    assert.deepEqual(problems(`12${NB}%`), [])
    assert.deepEqual(problems('Deux  espaces'), ['two spaces in a row'])
    assert.deepEqual(problems(' Espace'), ['leading or trailing white space'])
  })

  it('finds banned wording, folded and with word edges, and honors the entry allow list', () => {
    const problems = (text: string) => run({ ...fr, save: text }).map((p) => p.replace('fx: save: ', ''))
    assert.deepEqual(problems('Envoyer un E-Mail'), ['fr.anglicism.email: use courriel'])
    assert.deepEqual(problems('Vos emails'), ['fr.anglicism.email: use courriel'])
    assert.deepEqual(problems('Un courriel'), [])
    assert.deepEqual(problems('Un emailer'), [])
    assert.deepEqual(problems('Vérifier l’e-mail du serveur'), [])
    assert.deepEqual(problems('Vérifier l’e-mail du serveur et un email'), ['fr.anglicism.email: use courriel'])
  })

  it('does not read a package name, a scoped name or an address as the forbidden word', () => {
    const rows: Context = {
      banned,
      used: new Set(['save', 'greet', 'files']),
      glossary: [
        {
          en: 'plugin',
          fr: 'module d’extension',
          forbidden: ['plugin', 'plugiciel'],
          partOfSpeech: 'noun',
          note: '',
          source: 'test',
        },
      ],
    }
    const english = { ...en, save: 'Install the plugin' }
    const problems = (text: string) => run({ ...fr, save: text }, english, rows).map((p) => p.replace('fx: save: ', ''))
    assert.deepEqual(problems('Installez haraka-plugin-dkim et @haraka/plugin-spf'), [])
    assert.deepEqual(problems('Installez haraka-plugin.'), [])
    assert.deepEqual(problems('Voir (haraka-plugin-syslog), puis le module d’extension'), [])
    assert.deepEqual(problems('Voir jmap.plugin.get, dav.plugin et $plugin'), [])
    assert.deepEqual(problems('Voir le plugin.'), ['glossary: "plugin" is "module d’extension", not "plugin"'])
    assert.deepEqual(problems('Installez le plugin'), ['glossary: "plugin" is "module d’extension", not "plugin"'])
    assert.deepEqual(problems('Installez le plugiciel'), [
      'glossary: "plugin" is "module d’extension", not "plugiciel"',
    ])
    assert.deepEqual(problems('Installez le plugin-dkim'), ['glossary: "plugin" is "module d’extension", not "plugin"'])
    assert.deepEqual(problems('Installez le plugin dkim-plugin-x'), [
      'glossary: "plugin" is "module d’extension", not "plugin"',
    ])
  })

  it('finds a glossary term written the forbidden way, only where English uses the term', () => {
    const english = { ...en, save: 'Move to junk' }
    const problems = (text: string) => run({ ...fr, save: text }, english).map((p) => p.replace('fx: save: ', ''))
    assert.deepEqual(problems('Déplacer vers le spam'), ['glossary: "junk" is "pourriel", not "spam"'])
    assert.deepEqual(problems('Déplacer vers les indésirables'), [])
    assert.deepEqual(problems('Déplacer vers les Indésirable'), ['glossary: "junk" is "pourriel", not "indésirable"'])
    assert.deepEqual(run({ ...fr, save: 'Le spam' }), [])
    assert.deepEqual(problems('Déplacer vers un pourriel'), [])
  })

  it('reads a glossary term with a qualifier or alternatives, and lets a recommended term hold a forbidden word', () => {
    const rows = (...r: Partial<GlossaryRow>[]): Context => ({
      banned,
      used: new Set(['save', 'greet', 'files']),
      glossary: r.map((x) => ({ en: '', fr: '', forbidden: [], partOfSpeech: 'noun', note: '', source: 'test', ...x })),
    })
    const english = { ...en, save: 'Mark as spam in the mailbox' }
    const problems = (text: string, ctx: Context) =>
      run({ ...fr, save: text }, english, ctx).map((p) => p.replace('fx: save: ', ''))
    const spam = rows({ en: 'junk / spam', fr: 'pourriel', forbidden: ['courrier indésirable'] })
    assert.deepEqual(problems('Un courrier indésirable', spam), [
      'glossary: "junk / spam" is "pourriel", not "courrier indésirable"',
    ])
    const qualified = rows({ en: 'junk (noun)', fr: 'pourriel', forbidden: ['spam'] })
    assert.deepEqual(run({ ...fr, save: 'Le spam' }, { ...en, save: 'Move to junk' }, qualified), [
      'fx: save: glossary: "junk (noun)" is "pourriel", not "spam"',
    ])
    const boxes = rows(
      { en: 'mailbox (account)', fr: 'boîte aux lettres', forbidden: ['dossier'] },
      { en: 'mailbox (folder)', fr: 'dossier', forbidden: ['boîte aux lettres'] },
    )
    assert.deepEqual(problems('Dans la boîte aux lettres', boxes), [])
    assert.deepEqual(problems('Dans le dossier', boxes), [])
    const identity = rows({ en: 'identity', fr: 'identité d’envoi', forbidden: ['identité'] })
    const you = { ...en, save: 'Your identity' }
    assert.deepEqual(run({ ...fr, save: 'Votre identité d’envoi' }, you, identity), [])
    assert.deepEqual(
      run({ ...fr, save: 'Votre identité d’envoi' }, you, rows({ ...identity.glossary[0], fr: 'profil' })),
      ['fx: save: glossary: "identity" is "profil", not "identité"'],
    )
  })

  it('matches the English glossary term without regard to accents', () => {
    const ctx: Context = {
      banned,
      glossary: [{ en: 'cafe', fr: 'café', forbidden: ['bar'], partOfSpeech: 'noun', note: '', source: 'test' }],
      used: new Set(['save', 'greet', 'files']),
    }
    assert.deepEqual(run({ ...fr, save: 'Un bar' }, { ...en, save: 'A Café' }, ctx), [
      'fx: save: glossary: "cafe" is "café", not "bar"',
    ])
  })

  it('finds an unused key, and keeps one under a dynamic prefix', () => {
    assert.deepEqual(run(fr, en, used('save', 'greet')), ['fx: files: unused key'])
    assert.deepEqual(run(fr, en, used('save', 'greet'), ['fil']), [])
  })
})

describe('the helpers', () => {
  it('fold removes accents and normalizes apostrophes and spaces', () => {
    assert.equal(fold(`Éléphant d’été${NB}!`), "Elephant d'ete !")
  })

  it('bannedHits runs the entry flags and refuses g and y', () => {
    assert.deepEqual(bannedHits('EMAIL', banned).length, 1)
    for (const flags of ['i', 'giu', 'yu'])
      assert.throws(() => bannedHits('x', [{ ...(banned[0] as BannedEntry), flags }]), /flags must include u/)
  })

  it('parses CSV with quotes, commas, line breaks and a last line without a newline', () => {
    assert.deepEqual(parseCsv('a,"b,c",d\n"x ""y""","line\nbreak",\nlast'), [
      ['a', 'b,c', 'd'],
      ['x "y"', 'line\nbreak', ''],
      ['last'],
    ])
  })

  it('parses the glossary and refuses a wrong header and a short row', () => {
    const header = GLOSSARY_COLUMNS.join(',')
    assert.deepEqual(
      parseGlossary(`${header}\njunk,pourriel,spam | indésirable,noun,"a, b",GDT\nfile,fichier,,noun,,usage\n`),
      [
        {
          en: 'junk',
          fr: 'pourriel',
          forbidden: ['spam', 'indésirable'],
          partOfSpeech: 'noun',
          note: 'a, b',
          source: 'GDT',
        },
        { en: 'file', fr: 'fichier', forbidden: [], partOfSpeech: 'noun', note: '', source: 'usage' },
      ],
    )
    assert.throws(() => parseGlossary('en,fr\n'), /header must be/)
    assert.throws(() => parseGlossary(`${header}\njunk,pourriel\n`), /row 2 needs six columns/)
  })

  it('collects the string literals of product code and skips catalogs and tests', () => {
    const root = tmpDir('i18n-used')
    writeTree(root, {
      'pkg/src/a.ts': "t('list.empty'); const x = \"two.words\"; const y = `tpl.key`; it's // done\n",
      'pkg/src/a.i18n.ts': "export const en = { 'only.in.catalog': 'x' }\n",
      'pkg/src/a.test.ts': "t('only.in.test')\n",
      'pkg/ui/b.tsx': "<p>{t('ui.key')}</p> 'unterminated\n",
    })
    const found = usedStrings(
      root,
      ['pkg/{src,ui}/**/*.{ts,tsx}'],
      (f) => f.endsWith('.i18n.ts') || f.endsWith('.test.ts'),
    )
    assert.deepEqual([...found].filter((s) => s.includes('.')).sort(), ['list.empty', 'tpl.key', 'two.words', 'ui.key'])
  })

  it('reports a review status that is neither value, and a namespace that does not exist', () => {
    assert.deepEqual(reviewProblems({ a: 'agent', b: 'community' }, ['a', 'b']), [])
    assert.deepEqual(reviewProblems({ a: 'machine', c: 'agent' }, ['a']), [
      'review.json: a: status must be agent or community',
      'review.json: c: no such namespace',
    ])
  })
})

describe('the fr-CA reference files', () => {
  const entries = loadBanned()
  const rows = loadGlossary()

  it('has banned entries with unique ids, safe patterns and the u flag', async () => {
    assert.ok(entries.length > 0)
    assert.equal(new Set(entries.map((e) => e.id)).size, entries.length)
    for (const e of entries) {
      assert.ok(e.reason && e.use, e.id)
      assert.ok(Array.isArray(e.allow), e.id)
      assert.match(e.flags, /^[iu]+$/, e.id)
      assert.ok(e.flags.includes('u'), e.id)
      new RegExp(e.pattern, e.flags)
    }
    for (const e of entries) {
      const result = await check(e.pattern, e.flags, {
        timeout: null,
        attackTimeout: null,
        incubationTimeout: null,
        seedingTimeout: null,
      })
      assert.equal(result.status, 'safe', `${e.id} can backtrack super-linearly`)
    }
  })

  it('lets protocol words through that the banned wording would hit, and still catches the plain words', () => {
    const ids = (text: string) => bannedHits(text, entries).map((e) => e.id)
    assert.deepEqual(ids('Les mécanismes PLAIN ou LOGIN'), [])
    assert.deepEqual(ids('Votre login'), ['fr.term.login'])
    assert.deepEqual(ids('Le serveur vérifie MAIL FROM et RCPT TO'), [])
    assert.deepEqual(ids('Un paramètre MAIL/RCPT inconnu'), [])
    assert.deepEqual(ids('Dans K-9 Mail ou Apple Mail, ouvrez Réglages → Apps → Mail → Comptes'), [])
    assert.deepEqual(ids('Voir draft-ietf-jmap-filenode-22'), [])
    assert.deepEqual(ids('Voir le draft'), ['fr.term.drafts'])
    assert.deepEqual(ids('Un mail de plus'), ['fr.term.mail'])
    assert.deepEqual(ids('Un mail FROM'), ['fr.term.mail'])
  })

  it('has glossary rows with unique English terms, a French term, and sources', () => {
    assert.ok(rows.length >= 150)
    assert.equal(new Set(rows.map((r) => r.en.toLowerCase())).size, rows.length, 'duplicate English term')
    for (const r of rows) {
      assert.ok(r.en && r.fr && r.source, `${r.en}: needs en, fr-CA and source`)
      assert.ok(['noun', 'verb', 'adjective', 'phrase'].includes(r.partOfSpeech), `${r.en}: part of speech`)
    }
  })

  it('never recommends a banned wording or its own forbidden term', () => {
    for (const r of rows) {
      assert.deepEqual(
        bannedHits(r.fr, entries).map((e) => e.id),
        [],
        `${r.en}: ${r.fr}`,
      )
      for (const word of r.forbidden) assert.notEqual(r.fr.toLowerCase(), word.toLowerCase(), `${r.en}: ${word}`)
    }
  })
})

describe('the registered namespaces', () => {
  it('are complete in fr-CA, typographically right, free of banned wording and without unused keys', async () => {
    const { namespaces: registered, failed } = await loadRegistered(ROOT)
    assert.deepEqual(failed, [])
    const skip = (f: string) => /\.(?:i18n|fr-CA|test)\.tsx?$|\/(?:test|e2e)\//.test(f)
    const ctx: Context = {
      banned: loadBanned(),
      glossary: loadGlossary(),
      used: usedStrings(ROOT, ['packages/*/*/{src,ui}/**/*.{ts,tsx}', 'plugins/*/**/*.{ts,tsx}'], skip),
    }
    const problems = checkCatalogs(registered, ctx)
    assert.deepEqual(problems, [])
    assert.deepEqual(
      reviewProblems(
        loadReview(),
        registered.map((n) => n.name),
      ),
      [],
    )
  })
})
