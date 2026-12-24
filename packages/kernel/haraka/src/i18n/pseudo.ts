import { tokenize } from './message.ts'

const ACCENTED: Readonly<Record<string, string>> = {
  a: 'á',
  b: 'ƀ',
  c: 'ç',
  d: 'ð',
  e: 'é',
  f: 'ƒ',
  g: 'ĝ',
  h: 'ĥ',
  i: 'í',
  j: 'ĵ',
  k: 'ķ',
  l: 'ĺ',
  m: 'ɱ',
  n: 'ñ',
  o: 'ó',
  p: 'þ',
  q: 'ɋ',
  r: 'ŕ',
  s: 'š',
  t: 'ţ',
  u: 'ú',
  v: 'ṽ',
  w: 'ŵ',
  x: 'ẋ',
  y: 'ý',
  z: 'ž',
  A: 'Á',
  B: 'Ɓ',
  C: 'Ç',
  D: 'Ð',
  E: 'É',
  F: 'Ƒ',
  G: 'Ĝ',
  H: 'Ĥ',
  I: 'Í',
  J: 'Ĵ',
  K: 'Ķ',
  L: 'Ĺ',
  M: 'Ṁ',
  N: 'Ñ',
  O: 'Ó',
  P: 'Þ',
  Q: 'Ɋ',
  R: 'Ŕ',
  S: 'Š',
  T: 'Ţ',
  U: 'Ú',
  V: 'Ṽ',
  W: 'Ŵ',
  X: 'Ẋ',
  Y: 'Ý',
  Z: 'Ž',
}

const FILLER = ' lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor'

/**
 * English as the pseudo-locale `en-XA` shows it: accented letters, about 30% longer, in brackets. Placeholders stay
 * as they are. Text that renders whole in this locale and still reads as English is a string no catalog controls.
 */
export function pseudoize(message: string): string {
  let length = 0
  let out = ''
  for (const token of tokenize(message)) {
    if (typeof token !== 'string') {
      out += `{${token.name}}`
      continue
    }
    length += token.length
    for (const c of token) out += ACCENTED[c] ?? c
  }
  const padding = Math.ceil(length * 0.3)
  return `[${out}${FILLER.repeat(Math.ceil(padding / FILLER.length)).slice(0, padding)}]`
}
