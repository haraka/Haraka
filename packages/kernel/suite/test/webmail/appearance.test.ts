import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ACCENTS,
  APPEARANCE_KEYS,
  type Appearance,
  CACHE_KEYS,
  cacheValue,
  DEFAULT_APPEARANCE,
  DENSITIES,
  isAppearance,
  knownChoices,
  readCache,
  reconcile,
  ROW_HEIGHT,
  rootAttributes,
} from '../../src/webmail/appearance.ts'
import { block as blockOf, colour, css, over, pair, type Rgba, ratio } from './support/css-colours.ts'

const cacheOf = (stored: Record<string, string>) => readCache((k) => stored[k] ?? null)

describe('validating a preference record', () => {
  it('accepts known choices, and ignores keys another version wrote', () => {
    assert.ok(isAppearance({}))
    assert.ok(isAppearance({ density: 'compact', pane: 'bottom', preview: false, font: 'serif' }))
    assert.deepEqual(knownChoices({ density: 'compact', font: 'serif', accent: 'teal' }), {
      density: 'compact',
      accent: 'teal',
    })
  })

  it('refuses an unknown choice of a known key, and anything but a record', () => {
    for (const bad of [{ density: 'tiny' }, { pane: true }, { preview: 'yes' }, { accent: 'pink' }, null, [], 'x', 7])
      assert.equal(isAppearance(bad), false, JSON.stringify(bad))
  })

  it('drops bad choices and non-records when reading a record leniently', () => {
    assert.deepEqual(knownChoices({ density: 'tiny', theme: 'dark' }), { theme: 'dark' })
    for (const bad of [null, [], 'x', 7]) assert.deepEqual(knownChoices(bad), {})
  })
})

describe('the device cache', () => {
  it('reads nothing as the defaults', () => {
    assert.deepEqual(cacheOf({}), DEFAULT_APPEARANCE)
  })

  it('keeps the theme and the reading pane an earlier version stored', () => {
    assert.deepEqual(cacheOf({ 'webmail.theme': 'dark', 'webmail.pane': 'right' }), {
      ...DEFAULT_APPEARANCE,
      theme: 'dark',
      pane: 'right',
    })
  })

  it('reads every preference it stores, and ignores a damaged value', () => {
    const all: Appearance = {
      theme: 'light',
      density: 'compact',
      pane: 'bottom',
      preview: false,
      avatars: false,
      accent: 'rose',
    }
    const stored = Object.fromEntries(APPEARANCE_KEYS.map((k) => [CACHE_KEYS[k], String(all[k])]))
    assert.deepEqual(cacheOf(stored), all)
    assert.deepEqual(cacheOf({ 'webmail.density': 'tiny', 'webmail.preview': 'maybe', 'webmail.accent': 'pink' }), {
      ...DEFAULT_APPEARANCE,
    })
  })

  it('stores a default as nothing', () => {
    for (const k of APPEARANCE_KEYS) assert.equal(cacheValue(k, DEFAULT_APPEARANCE[k]), null, k)
    assert.equal(cacheValue('pane', 'bottom'), 'bottom')
    assert.equal(cacheValue('avatars', false), 'false')
  })
})

describe('the account and the device', () => {
  it('lets the account win key by key', () => {
    const device = { ...DEFAULT_APPEARANCE, theme: 'dark', density: 'compact' } as const
    const { effective, seed } = reconcile({ theme: 'light', density: 'comfortable' }, device)
    assert.equal(effective.theme, 'light')
    assert.equal(effective.density, 'comfortable')
    assert.deepEqual(seed, {})
  })

  it('keeps a device choice the account has not stored yet, and returns it to be stored', () => {
    const device = { ...DEFAULT_APPEARANCE, theme: 'dark', pane: 'right', accent: 'teal' } as const
    const { effective, seed } = reconcile({ accent: 'green' }, device)
    assert.deepEqual(effective, { ...device, accent: 'green' })
    assert.deepEqual(seed, { theme: 'dark', pane: 'right' })
  })

  it('stores nothing for a device that holds only defaults', () => {
    assert.deepEqual(reconcile({}, DEFAULT_APPEARANCE), { effective: DEFAULT_APPEARANCE, seed: {} })
  })
})

describe('what the style sheet is told', () => {
  it('sets an attribute for each choice away from the default, and removes the others', () => {
    assert.deepEqual(rootAttributes(DEFAULT_APPEARANCE), {
      'data-theme': null,
      'data-density': null,
      'data-accent': null,
      'data-preview': null,
      'data-avatars': null,
    })
    assert.deepEqual(
      rootAttributes({
        theme: 'dark',
        density: 'compact',
        pane: 'bottom',
        preview: false,
        avatars: false,
        accent: 'teal',
      }),
      {
        'data-theme': 'dark',
        'data-density': 'compact',
        'data-accent': 'teal',
        'data-preview': 'off',
        'data-avatars': 'off',
      },
    )
  })

  it('gives every density a row height, and compact is smaller but keeps room for two lines and a 44px target', () => {
    for (const d of DENSITIES) assert.ok(ROW_HEIGHT[d] >= 44, d)
    assert.ok(ROW_HEIGHT.compact < ROW_HEIGHT.comfortable)
  })

  it('keeps the row height of the style sheet out of the style sheet', () => {
    assert.doesNotMatch(css, /--row:/)
    assert.match(css, /height: var\(--row\)/)
  })
})

describe('accent presets', () => {
  /** The custom properties of a block: `:root {` for the default colours, else `[data-accent="id"] {`. */
  const block = (id: string): Record<string, string> => blockOf(id === 'blue' ? ':root {' : `[data-accent="${id}"] {`)

  const page = block('blue')
  const surfaces = (mode: 0 | 1) => colour(pair(page['--bg'] as string)[mode])

  for (const id of ACCENTS) {
    const props = { ...page, ...(id === 'blue' ? {} : block(id)) }
    const tone = (name: string, mode: 0 | 1): Rgba => colour(pair(props[name] as string)[mode])
    for (const mode of [0, 1] as const) {
      const scheme = mode === 0 ? 'light' : 'dark'
      const bg = surfaces(mode)
      it(`${id}, ${scheme}: text on the accent and its hover reads at 4.5:1`, () => {
        assert.ok(ratio(tone('--accent-fg', mode), tone('--accent', mode)) >= 4.5, 'accent')
        assert.ok(ratio(tone('--accent-fg', mode), tone('--accent-hover', mode)) >= 4.5, 'hover')
      })
      it(`${id}, ${scheme}: accent text reads at 4.5:1 on the page, a selected row and a tint`, () => {
        const ink = tone('--accent-ink', mode)
        assert.ok(ratio(ink, bg) >= 4.5, 'page')
        assert.ok(ratio(ink, over(tone('--accent-soft', mode), bg)) >= 4.5, 'tint')
        assert.ok(ratio(ink, over(tone('--sel', mode), bg)) >= 4.5, 'selection')
      })
      it(`${id}, ${scheme}: the focus border and the accent marks stand out from the page at 3:1`, () => {
        assert.ok(ratio(tone('--accent', mode), bg) >= 3)
      })
    }
  }

  it('overrides the same properties in every preset, so none keeps a colour of the blue', () => {
    const names = [
      '--accent',
      '--accent-hover',
      '--accent-ink',
      '--accent-fg',
      '--accent-soft',
      '--sel',
      '--focus-ring',
      '--shadow-primary',
    ]
    for (const id of ACCENTS.filter((a) => a !== 'blue'))
      assert.deepEqual(Object.keys(block(id)).sort(), [...names].sort(), id)
  })
})
