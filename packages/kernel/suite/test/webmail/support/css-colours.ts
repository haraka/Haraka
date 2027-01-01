import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

export const css = readFileSync(new URL('../../../ui/webmail/styles.css', import.meta.url), 'utf8')

/** The top-level comma split of `light-dark(a, b)`. */
export const pair = (value: string): [string, string] => {
  const inner = /^light-dark\((.*)\)$/s.exec(value.trim())?.[1] ?? assert.fail(`not light-dark: ${value}`)
  let depth = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '(') depth++
    else if (inner[i] === ')') depth--
    else if (inner[i] === ',' && depth === 0) return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()]
  }
  return assert.fail(`no pair: ${value}`)
}

/** The declarations of the rule that starts with `head` (`:root {`, `.quota .meter {`), as property to value. */
export const block = (head: string): Record<string, string> => {
  const start = css.indexOf(head)
  assert.notEqual(start, -1, `no block for ${head}`)
  const body = css.slice(start + head.length, css.indexOf('\n}', start))
  return Object.fromEntries([...body.matchAll(/^\s*([\w-]+):\s*(.+?);?$/gm)].map((m) => [m[1], m[2] as string]))
}

export type Rgba = readonly [number, number, number, number]

export const colour = (text: string): Rgba => {
  const hex = /^#([0-9a-f]{6})$/i.exec(text)
  if (hex) {
    const n = Number.parseInt(hex[1] as string, 16)
    return [n >> 16, (n >> 8) & 255, n & 255, 1]
  }
  const f = /^rgba?\(([^)]+)\)$/.exec(text)?.[1]?.split(',').map(Number) ?? assert.fail(`colour: ${text}`)
  return [f[0] as number, f[1] as number, f[2] as number, f[3] ?? 1]
}

export const over = (top: Rgba, under: Rgba): Rgba => {
  const a = top[3]
  return [0, 1, 2].map((i) => (top[i] as number) * a + (under[i] as number) * (1 - a)).concat(1) as unknown as Rgba
}

const luminance = ([r, g, b]: Rgba): number => {
  const lin = (c: number) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

/** The WCAG contrast ratio of two opaque colours. */
export const ratio = (a: Rgba, b: Rgba): number => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}
