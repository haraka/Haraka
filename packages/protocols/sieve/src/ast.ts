import { type Position, SieveSyntaxError, type Token, tokenize } from './lexer.ts'

/** RFC 5228 §8.2: the generic grammar, before any command is checked against its definition. */
export type Argument =
  | { readonly kind: 'strings'; readonly values: readonly string[]; readonly list: boolean; readonly pos: Position }
  | { readonly kind: 'number'; readonly value: number; readonly pos: Position }
  | { readonly kind: 'tag'; readonly name: string; readonly pos: Position }

export interface TestNode {
  readonly name: string
  readonly args: readonly Argument[]
  readonly tests: readonly TestNode[]
  readonly pos: Position
}

export interface CommandNode extends TestNode {
  /** Null when the command ends with ";". */
  readonly block: readonly CommandNode[] | null
}

export interface ParseLimits {
  /** Nesting of blocks and tests. */
  readonly maxDepth: number
  /** Total tokens: bounds the work any later pass can do. */
  readonly maxTokens: number
}

export const DEFAULT_PARSE_LIMITS: ParseLimits = { maxDepth: 64, maxTokens: 500_000 }

/** Generic parse of a whole script; throws `SieveSyntaxError` at the first error. */
export function parseScript(source: string, limits: ParseLimits = DEFAULT_PARSE_LIMITS): CommandNode[] {
  const tokens = tokenize(source)
  if (tokens.length > limits.maxTokens)
    throw new SieveSyntaxError(`script has more than ${limits.maxTokens} tokens`, { line: 1, column: 1 })
  let at = 0
  const peek = () => tokens[at] as Token
  const next = () => tokens[at++] as Token
  const fail = (message: string, t: Token = peek()): never => {
    throw new SieveSyntaxError(message, t.pos)
  }
  const describe = (t: Token) =>
    t.type === 'eof' ? 'end of script' : 'value' in t ? `${t.type} ${JSON.stringify(t.value)}` : `"${t.type}"`

  const commands = commandList(0)
  if (peek().type !== 'eof') fail(`unexpected ${describe(peek())}`)
  return commands

  function commandList(depth: number): CommandNode[] {
    const list: CommandNode[] = []
    while (peek().type === 'identifier') list.push(command(depth))
    return list
  }

  function command(depth: number): CommandNode {
    if (depth > limits.maxDepth) fail('blocks nested too deeply')
    const t = next() as Extract<Token, { type: 'identifier' }>
    const { args, tests } = argumentsOf(depth)
    const end = next()
    if (end.type === ';') return { name: t.value, args, tests, block: null, pos: t.pos }
    if (end.type !== '{') fail(`expected ";" or "{" after ${t.value}, found ${describe(end)}`, end)
    const block = commandList(depth + 1)
    const close = next()
    if (close.type !== '}') fail(`expected "}" to close the block of ${t.value}, found ${describe(close)}`, close)
    return { name: t.value, args, tests, block, pos: t.pos }
  }

  function argumentsOf(depth: number): { args: Argument[]; tests: TestNode[] } {
    const args: Argument[] = []
    for (;;) {
      const t = peek()
      if (t.type === 'string') {
        next()
        args.push({ kind: 'strings', values: [t.value], list: false, pos: t.pos })
      } else if (t.type === 'number') {
        next()
        args.push({ kind: 'number', value: t.value, pos: t.pos })
      } else if (t.type === 'tag') {
        next()
        args.push({ kind: 'tag', name: t.value, pos: t.pos })
      } else if (t.type === '[') {
        next()
        args.push({ kind: 'strings', values: stringList(), list: true, pos: t.pos })
      } else break
    }
    const t = peek()
    if (t.type === 'identifier') return { args, tests: [test(depth + 1)] }
    if (t.type === '(') {
      next()
      const tests = [test(depth + 1)]
      while (peek().type === ',') {
        next()
        tests.push(test(depth + 1))
      }
      const close = next()
      if (close.type !== ')') fail(`expected "," or ")" in a test list, found ${describe(close)}`, close)
      return { args, tests }
    }
    return { args, tests: [] }
  }

  function stringList(): string[] {
    const values: string[] = []
    for (;;) {
      const s = next()
      if (s.type !== 'string') fail(`expected a string in a string list, found ${describe(s)}`, s)
      values.push((s as Extract<Token, { type: 'string' }>).value)
      const sep = next()
      if (sep.type === ']') return values
      if (sep.type !== ',') fail(`expected "," or "]" in a string list, found ${describe(sep)}`, sep)
    }
  }

  function test(depth: number): TestNode {
    if (depth > limits.maxDepth) fail('tests nested too deeply')
    const t = next()
    if (t.type !== 'identifier') fail(`expected a test, found ${describe(t)}`, t)
    const { args, tests } = argumentsOf(depth)
    return { name: (t as Extract<Token, { type: 'identifier' }>).value, args, tests, pos: t.pos }
  }
}
