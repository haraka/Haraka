import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  DEFAULT_LIMITS,
  escapeHtml,
  parseTemplate,
  renderTemplate,
  TemplateError,
} from '../../src/bulk-inject/template.ts'

const render = (source: string, data: unknown, html = true, limits = DEFAULT_LIMITS) =>
  renderTemplate(parseTemplate(source, limits), data, { escape: html, limits })

/**
 * Template, data, and what Handlebars 4.7 (MIT) renders, null where it refuses the template. Most rows are cases of
 * the Handlebars spec (spec/basic.js, blocks.js, builtins.js, whitespace-control.js) and the Mustache spec sections it
 * runs; the expected strings were produced by Handlebars itself.
 */
const CONFORMANCE: readonly [string, unknown, string | null][] = [
  ['Hello {{name}}!', { name: 'World' }, 'Hello World!'],
  ['{{a.b.c}}', { a: { b: { c: '<x>&"\'`=' } } }, '&lt;x&gt;&amp;&quot;&#x27;&#x60;&#x3D;'],
  ['{{{a}}} {{&a}} {{a}}', { a: '<b>' }, '<b> <b> &lt;b&gt;'],
  ['{{missing}}|{{a.missing.deep}}', { a: {} }, '|'],
  ['{{constructor}}|{{__proto__}}|{{a.constructor.name}}|{{toString}}', { a: {} }, '|||'],
  ['{{#if x}}yes{{else}}no{{/if}}', { x: 0 }, 'no'],
  ['{{#if x}}yes{{else}}no{{/if}}', { x: [] }, 'no'],
  ['{{#if x}}yes{{else}}no{{/if}}', { x: {} }, 'yes'],
  ['{{#if x}}yes{{else}}no{{/if}}', { x: '' }, 'no'],
  ['{{#if x}}yes{{else if y}}y{{else}}no{{/if}}', { y: 1 }, 'y'],
  ['{{#if x}}yes{{else unless y}}noty{{else}}no{{/if}}', { y: 0 }, 'noty'],
  ['{{#unless x}}u{{else}}e{{/unless}}', { x: false }, 'u'],
  [
    '{{#each list}}{{@index}}:{{this}}{{#if @first}}F{{/if}}{{#if @last}}L{{/if}},{{/each}}',
    { list: ['a', 'b', 'c'] },
    '0:aF,1:b,2:cL,',
  ],
  ['{{#each obj}}{{@key}}={{.}};{{/each}}', { obj: { a: 1, b: 2 } }, 'a=1;b=2;'],
  ['{{#each list}}x{{else}}empty{{/each}}', { list: [] }, 'empty'],
  [
    '{{#each list}}{{name}} of {{../title}} {{@root.title}}\n{{/each}}',
    { title: 'T', list: [{ name: 'n1' }, { name: 'n2' }] },
    'n1 of T T\nn2 of T T\n',
  ],
  ['{{#with person}}{{first}} {{last}}{{/with}}', { person: { first: 'A', last: 'B' } }, 'A B'],
  ['{{#with person}}{{first}}{{else}}none{{/with}}', {}, 'none'],
  ['{{#people}}{{name}},{{/people}}', { people: [{ name: 'a' }, { name: 'b' }] }, 'a,b,'],
  ['{{#person}}{{name}}{{/person}}', { person: { name: 'p' } }, 'p'],
  ['{{#flag}}{{name}}{{/flag}}', { flag: true, name: 'n' }, 'n'],
  ['{{^list}}none{{/list}}', { list: [] }, 'none'],
  ['{{#if a}}A{{^}}B{{/if}}', { a: false }, 'B'],
  ['{{! comment }}x{{!-- has }} inside --}}y', {}, 'xy'],
  ['\\{{name}} {{name}}', { name: 'n' }, '{{name}} n'],
  ['\\\\{{name}}', { name: 'n' }, '\\n'],
  ['a {{~name~}} b', { name: 'n' }, 'anb'],
  ['a\n  {{~#if x~}}\n  b\n  {{~/if~}}\n c', { x: true }, 'abc'],
  [
    '<ul>\n  {{#each items}}\n  <li>{{this}}</li>\n  {{/each}}\n</ul>\n',
    { items: [1, 2] },
    '<ul>\n  <li>1</li>\n  <li>2</li>\n</ul>\n',
  ],
  ['{{#if a}}\nyes\n{{else}}\nno\n{{/if}}\n', { a: 1 }, 'yes\n'],
  ['{{#if a}}\r\nyes\r\n{{else}}\r\nno\r\n{{/if}}\r\nend', { a: 0 }, 'no\r\nend'],
  ['  {{#if a}}\n  x\n  {{/if}}  \nnext', { a: 1 }, '  x\nnext'],
  ['{{#if a}}\n{{#if b}}\nboth\n{{/if}}\n{{/if}}', { a: 1, b: 1 }, 'both\n'],
  ['line {{#if a}}\nx\n{{/if}}', { a: 1 }, 'line \nx\n'],
  ['  {{! comment }}\nafter', {}, 'after'],
  [
    '{{#each list}}\n{{interest}}\n{{/each}}',
    { list: [{ interest: 'Sports' }, { interest: 'Travel' }] },
    'Sports\nTravel\n',
  ],
  [
    '{{list}}|{{obj}}|{{t}}|{{f}}|{{n}}|{{z}}',
    { list: [1, [2, 3], { a: 1 }], obj: { a: 1 }, t: true, f: false, n: null, z: 0 },
    '1,2,3,[object Object]|[object Object]|true|false||0',
  ],
  ['{{[weird key]}} {{a.[b c]}}', { 'weird key': 'w', a: { 'b c': 'bc' } }, 'w bc'],
  ['{{this.name}} {{./name}} {{this}}', { name: 'N' }, 'N N [object Object]'],
  ['{{#each a}}{{#each this}}{{../x}}{{x}}{{/each}}{{/each}}', { a: [[{ x: 1 }], [{ x: 2 }]] }, '12'],
  ['{{#each a}}{{@index}}{{#each this}}{{@index}}{{/each}}{{/each}}', { a: [[1, 2], [3]] }, '00110'],
  ['{{#each a}}{{#if this}}{{../../top}}{{/if}}{{/each}}', { top: 'T', a: [1] }, ''],
  ['{{#each a}}{{#with this}}{{../v}}{{/with}}{{/each}}', { a: [{ v: 'inner' }] }, ''],
  ['{{list.length}} {{name.length}}', { list: [1, 2, 3], name: 'abc' }, '3 3'],
  ['{{#each s}}{{this}}{{/each}}', { s: 'abc' }, ''],
  ['{{a/b}}', { a: { b: 'slash' } }, 'slash'],
  ['{{ name }} {{  #if  name  }}y{{  /if  }}', { name: 'n' }, null],
  ['{{else}}', {}, null],
  ['{{#if}}x{{/if}}', {}, null],
  ['{{helper arg}}', {}, null],
  ['{{#if a}}x{{/unless}}', {}, null],
  ['{{#if a}}x', {}, null],
  ['{{> partial}}', {}, null],
  ['{{../a}}', { a: 'top' }, ''],
  ['{{@index}}', {}, ''],
  ['{{#each a}}{{@key}}{{/each}}', { a: [5] }, '0'],
  ['{{#if a}}{{else}}{{else}}{{/if}}', {}, null],
  ['{{#each a}}{{/each}}', { a: 5 }, ''],
  ['{{{raw~}}} x', { raw: 'r' }, null],
  ['{{#if a}}x{{else if b}}y{{/if}}z', { b: 1 }, 'yz'],
  ['{{#with a}}{{#with b}}{{../../c}}{{/with}}{{/with}}', { c: 'C', a: { b: {} } }, 'C'],
  ['{{#if a}}{{#if b}}inner{{/if}}{{else if c}}C{{else}}E{{/if}}', { a: 0, c: 1 }, 'C'],
  ['{{#each items}}{{else}}empty{{/each}}', { items: {} }, 'empty'],
  [' {{~foo~}} ', { foo: 'bar<' }, 'bar&lt;'],
  [' {{~{foo}~}} ', { foo: 'bar<' }, 'bar<'],
  ['{{#if foo~}}\n  bar  \n{{~/if}}', { foo: 1 }, 'bar'],
  ['  {{~#if foo~}} bar {{~/if~}}  ', { foo: 1 }, 'bar'],
  ['{{#if foo~}} bar {{~else~}} baz {{~/if}}', {}, 'baz'],
  ['{{#if foo~}} bar {{~^~}} baz {{~/if}}', {}, 'baz'],
  ['foo {{~! comment ~}} bar', {}, 'foobar'],
  ['foo {{!-- comment --}} bar', {}, 'foo  bar'],
  ['foo\n{{!-- comment --}}\nbar', {}, 'foo\nbar'],
  ['{{#none}}\n{{/none}}\n', {}, ''],
  ['| {{#boolean}} {{! Important Whitespace }}\n {{/boolean}} | \n', { boolean: true }, '|  \n  | \n'],
  [' | {{#boolean}} {{^boolean}} | \n', null, null],
  ['|\n  {{#boolean}}\n  =\n  {{/boolean}}\n|', { boolean: true }, '|\n  =\n|'],
  ['#{{#boolean}}\n/\n  {{/boolean}}', { boolean: true }, '#\n/\n'],
  ['  {{#boolean}}\n#{{/boolean}}\n/', { boolean: true }, '#\n/'],
  ['|\r\n{{#boolean}}\r\n{{/boolean}}\r\n|', { boolean: true }, '|\r\n|'],
  ['  {{#boolean}}\n#{{/boolean}}', { boolean: true }, '#'],
  ['#{{#boolean}}\n/\n  {{/boolean}}', { boolean: true }, '#\n/\n'],
  [
    '{{#each goodbyes}}{{text}}! {{/each}}cruel {{world}}!',
    { goodbyes: [{ text: 'goodbye' }, { text: 'Goodbye' }, { text: 'GOODBYE' }], world: 'world' },
    'goodbye! Goodbye! GOODBYE! cruel world!',
  ],
  [
    '{{#each goodbyes}}{{@index}}. {{text}}! {{/each}}cruel {{world}}!',
    { goodbyes: [{ text: 'goodbye' }, { text: 'Goodbye' }], world: 'world' },
    '0. goodbye! 1. Goodbye! cruel world!',
  ],
  [
    '{{#each goodbyes}}{{@key}}. {{text}}! {{/each}}cruel {{world}}!',
    { goodbyes: { '2': { text: 'GOODBYE' }, '<b>#1</b>': { text: 'goodbye' } }, world: 'world' },
    '2. GOODBYE! &lt;b&gt;#1&lt;/b&gt;. goodbye! cruel world!',
  ],
  [
    '{{#each goodbyes}}{{#if @first}}{{text}}! {{/if}}{{/each}}cruel {{world}}!',
    { goodbyes: [{ text: 'goodbye' }, { text: 'Goodbye' }], world: 'world' },
    'goodbye! cruel world!',
  ],
  [
    '{{#each goodbyes}}{{#if @last}}{{text}}! {{/if}}{{/each}}cruel {{world}}!',
    { goodbyes: [{ text: 'goodbye' }, { text: 'Goodbye' }], world: 'world' },
    'Goodbye! cruel world!',
  ],
  ['{{#with person}}{{first}} {{last}}{{/with}}', { person: { first: 'Alan', last: 'Johnson' } }, 'Alan Johnson'],
  ['{{#goodbyes}}{{../name}}{{/goodbyes}}', { goodbyes: [1], name: 'Alan' }, 'Alan'],
  ['{{#goodbye}}GOODBYE {{/goodbye}}cruel {{world}}!', { goodbye: false, world: 'world' }, 'cruel world!'],
  ['{{#goodbyes}}{{.}} {{/goodbyes}}', { goodbyes: ['a', 'b'] }, 'a b '],
  [
    '{{#outer}}Goodbye {{#inner}}cruel {{omg}}{{/inner}}{{/outer}}',
    { outer: [{ inner: [{ text: 'goodbye' }] }], omg: 'OMG!' },
    'Goodbye cruel ',
  ],
  [
    '{{#outer}}Goodbye {{#inner}}cruel {{../sibling}} {{../../omg}}{{/inner}}{{/outer}}',
    { omg: 'OMG!', outer: [{ sibling: 'sad', inner: [{ text: 'goodbye' }] }] },
    'Goodbye cruel sad OMG!',
  ],
  ['{{awesome}}', { awesome: "&'\\<>" }, '&amp;&#x27;\\&lt;&gt;'],
  [
    '{{awesome}}',
    { awesome: 'Escaped, <b> looks like: &lt;b&gt;' },
    'Escaped, &lt;b&gt; looks like: &amp;lt;b&amp;gt;',
  ],
  ['{{#if goodbye}}GOODBYE {{/if}}cruel {{world}}!', { goodbye: 'dummy', world: 'world' }, 'GOODBYE cruel world!'],
  ['{{#if goodbye}}GOODBYE {{/if}}cruel {{world}}!', { goodbye: ['foo'], world: 'world' }, 'GOODBYE cruel world!'],
  ['{{#if goodbye}}GOODBYE {{/if}}cruel {{world}}!', { goodbye: 0, world: 'world' }, 'cruel world!'],
  ['{{#with person}}{{name}}{{else}}No Person{{/with}}', {}, 'No Person'],
  ['{{#each goodbyes}}{{text}}{{else}}Nothing{{/each}}', { goodbyes: [] }, 'Nothing'],
  ['{{#each this}}{{this}}{{/each}}', ['a', 'b'], 'ab'],
  ['{{foo.bar.baz}}', { foo: null }, ''],
  ['{{foo-bar}} {{foo_bar}} {{$}}', { 'foo-bar': 1, foo_bar: 2, $: 3 }, '1 2 3'],
]

/** The templates and data of the Amazon SES developer guide (Advanced email personalization), as Handlebars renders them. */
const SES: readonly [string, unknown, string][] = [
  [
    'Dear {{contact.firstName}},\r\nYou have indicated that you are interested in receiving information about the following subjects:\r\n{{#each subscription}}\r\n{{interest}}\r\n{{/each}}\r\nYou can change these settings at any time by visiting the Preference Center at https://www.example.com/prefererences/i.aspx?id={{meta.userId}}',
    {
      meta: { userId: '51806220607' },
      contact: { firstName: 'Anaya', lastName: 'Iyer', city: 'Bengaluru', country: 'India', postalCode: '560052' },
      subscription: [{ interest: 'Sports' }, { interest: 'Travel' }, { interest: 'Cooking' }],
    },
    'Dear Anaya,\r\nYou have indicated that you are interested in receiving information about the following subjects:\r\nSports\r\nTravel\r\nCooking\r\nYou can change these settings at any time by visiting the Preference Center at https://www.example.com/prefererences/i.aspx?id=51806220607',
  ],
  [
    '<h1>Your Preferences</h1>\r\n<p>Dear {{contact.firstName}},</p>\r\n<p>You have indicated that you are interested in receiving information about the following subjects:</p>\r\n<ul>\r\n{{#each subscription}}\r\n<li>{{interest}}</li>\r\n{{/each}}\r\n</ul>\r\n<p>You can change these settings at any time by visiting the <a href=https://www.example.com/prefererences/i.aspx?id={{meta.userId}}>Preference Center</a>.</p>',
    {
      meta: { userId: '51806220607' },
      contact: { firstName: 'Anaya' },
      subscription: [{ interest: 'Sports' }, { interest: 'Travel' }, { interest: 'Cooking' }],
    },
    '<h1>Your Preferences</h1>\r\n<p>Dear Anaya,</p>\r\n<p>You have indicated that you are interested in receiving information about the following subjects:</p>\r\n<ul>\r\n<li>Sports</li>\r\n<li>Travel</li>\r\n<li>Cooking</li>\r\n</ul>\r\n<p>You can change these settings at any time by visiting the <a href=https://www.example.com/prefererences/i.aspx?id=51806220607>Preference Center</a>.</p>',
  ],
  [
    '{{#if favoriteanimal}}\r\n  Your favorite animal is {{favoriteanimal}}.\r\n{{else}}\r\n  You did not choose a favorite animal.\r\n{{/if}}',
    { favoriteanimal: 'Dog' },
    '  Your favorite animal is Dog.\r\n',
  ],
  [
    '{{#if favoriteanimal}}\r\n  Your favorite animal is {{favoriteanimal}}.\r\n{{else}}\r\n  You did not choose a favorite animal.\r\n{{/if}}',
    {},
    '  You did not choose a favorite animal.\r\n',
  ],
]

describe('template: Handlebars conformance', () => {
  for (const [source, data, expected] of CONFORMANCE) {
    it(JSON.stringify(source), () => {
      if (expected === null) assert.throws(() => render(source, data), TemplateError)
      else assert.equal(render(source, data), expected)
    })
  }
})

describe('template: SES examples', () => {
  for (const [source, data, expected] of SES) {
    it(source.slice(0, 40), () => assert.equal(render(source, data), expected))
  }
})

describe('template: refused constructs', () => {
  for (const source of [
    '{{#each a as |b|}}{{b}}{{/each}}',
    '{{lookup a "b"}}',
    '{{#if a b}}x{{/if}}',
    '{{> header}}',
    '{{a b=c}}',
    '{{#each}}x{{/each}}',
    '{{else foo}}',
    '{{#if a}}{{else each b}}x{{/if}}',
    '{{/if}}',
    '{{#if a}}x{{/each}}',
    '{{a',
    '{{!-- never closed',
    '{{@../index}}',
    '{{a..b}}',
    '{{a.}}',
    '{{@this}}',
  ])
    it(JSON.stringify(source), () => assert.throws(() => parseTemplate(source), TemplateError))
})

describe('template: own properties only', () => {
  it('finds nothing on the prototype chain', () => {
    const data = JSON.parse('{"a": {}, "list": [1], "s": "abc"}')
    assert.equal(
      render(
        '{{constructor}}|{{a.constructor.name}}|{{__proto__}}|{{a.hasOwnProperty}}|{{list.map}}|{{s.toUpperCase}}',
        data,
      ),
      '|||||',
    )
  })
  it('does not walk a JSON __proto__ key into Object.prototype', () => {
    const data = JSON.parse('{"__proto__": {"polluted": "yes"}}')
    assert.equal(render('{{polluted}}|{{__proto__.polluted}}', data), '|yes')
    assert.equal(({} as Record<string, unknown>).polluted, undefined)
  })
  it('prints an object with its own toString key as [object Object]', () => {
    assert.equal(render('{{a}}', { a: { toString: 'x', valueOf: 'y' } }), '[object Object]')
  })
})

describe('template: escaping', () => {
  it('escapes what Handlebars escapes', () =>
    assert.equal(escapeHtml(`&<>"'\`=x`), '&amp;&lt;&gt;&quot;&#x27;&#x60;&#x3D;x'))
  it('leaves values alone without escape', () => assert.equal(render('{{a}}', { a: '<b>' }, false), '<b>'))
})

describe('template: limits', () => {
  const limits = { maxOutput: 100, maxIterations: 10, maxDepth: 3 }
  it('stops output past maxOutput', () => {
    assert.equal(render('{{a}}', { a: 'x'.repeat(100) }, true, limits), 'x'.repeat(100))
    assert.throws(() => render('{{a}}!', { a: 'x'.repeat(100) }, true, limits), /output over 100/)
  })
  it('counts escaped output', () =>
    assert.throws(() => render('{{a}}', { a: '&'.repeat(30) }, true, limits), /output over 100/))
  it('stops loops past maxIterations, over every loop', () => {
    assert.equal(render('{{#each a}}{{/each}}', { a: Array(10).fill(1) }, true, limits), '')
    assert.throws(
      () =>
        render(
          '{{#each a}}{{#each this}}{{/each}}{{/each}}',
          {
            a: [
              [1, 2, 3],
              [4, 5, 6],
              [7, 8, 9],
            ],
          },
          true,
          limits,
        ),
      /more than 10 iterations/,
    )
  })
  it('refuses blocks nested past maxDepth', () => {
    assert.doesNotThrow(() => parseTemplate('{{#if a}}{{#if b}}{{#if c}}{{/if}}{{/if}}{{/if}}', limits))
    assert.throws(
      () => parseTemplate('{{#if a}}{{#if b}}{{#if c}}{{#if d}}{{/if}}{{/if}}{{/if}}{{/if}}', limits),
      /deeper than 3/,
    )
  })
  it('prints arrays nested past maxDepth as nothing', () =>
    assert.equal(render('{{a}}', { a: [1, [2, [3, [4]]]] }, true, limits), '1,2,3,'))
  it('takes a deep template within the default depth without recursion trouble', () => {
    const deep = `${'{{#with a}}'.repeat(32)}x${'{{/with}}'.repeat(32)}`
    let data: unknown = 'leaf'
    for (let i = 0; i < 32; i++) data = { a: data }
    assert.equal(render(deep, data), 'x')
    assert.throws(() => parseTemplate(`{{#with a}}${deep}{{/with}}`), /deeper than 32/)
  })
})
