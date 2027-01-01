import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ACCENTS } from '../../src/webmail/appearance.ts'
import { LABEL_COLORS } from '../../src/webmail/labels.ts'
import { block, colour, css, over, pair, type Rgba, ratio } from './support/css-colours.ts'

const HEAD = '/* Label colours */\n:root {'
const palette = block(HEAD)
const page = block(':root {')

const accentSel = (id: string): string => (id === 'blue' ? page : block(`[data-accent="${id}"] {`))['--sel'] as string

describe('label colours', () => {
  it('define a mark, an ink and a tint for each colour of the palette, and nothing else', () => {
    const names = LABEL_COLORS.flatMap((c) => [`--label-${c}`, `--label-${c}-ink`, `--label-${c}-soft`])
    assert.deepEqual(Object.keys(palette).sort(), names.sort())
  })

  for (const mode of [0, 1] as const) {
    const scheme = mode === 0 ? 'light' : 'dark'
    const tone = (value: string): Rgba => colour(pair(value)[mode])
    const surface = (name: string): Rgba => tone(page[name] as string)
    for (const id of LABEL_COLORS) {
      // a row on the page, a hovered row, and a selected row in every accent
      const surfaces: [string, Rgba][] = [
        ['page', surface('--bg')],
        ['hovered row', surface('--bg2')],
        ...ACCENTS.map((a): [string, Rgba] => [`selected row (${a})`, over(tone(accentSel(a)), surface('--bg'))]),
      ]
      it(`${id}, ${scheme}: the mark stands out at 3:1 and the name reads at 4.5:1 on the tint`, () => {
        const mark = tone(palette[`--label-${id}`] as string)
        const ink = tone(palette[`--label-${id}-ink`] as string)
        const soft = tone(palette[`--label-${id}-soft`] as string)
        for (const [where, under] of surfaces) {
          assert.ok(ratio(mark, under) >= 3, `mark on ${where}`)
          assert.ok(ratio(ink, over(soft, under)) >= 4.5, `name on ${where}`)
        }
      })
    }
  }

  it('are the only colours the label rules of the style sheet write', () => {
    const after = css.slice(css.indexOf(HEAD) + HEAD.length)
    const rules = after.slice(after.indexOf('\n}\n') + 3)
    assert.doesNotMatch(rules, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    assert.match(rules, /\.label-chip \{/)
  })
})
