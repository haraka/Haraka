import { definePlugin, reject, schema, type Infer, type StandardSchemaV1 } from 'haraka'

const s = schema({
  main: {
    domains: 'list',
    max_rcpts: 'int=100',
    mode: 'enum:a|b',
    token: 'secret?',
    t: { type: 'duration', default: 5 },
  },
})
type T = Infer<typeof s.shape>
export const x: T | null = null

// A compiled schema and a bare shape give the same config type.
export const compiled = definePlugin({
  name: 'compiled',
  config: { file: 'compiled.ini', schema: s },
  hooks: {
    rcpt(ctx) {
      const m: 'a' | 'b' = ctx.config.main.mode
      const n: number = ctx.config.main.max_rcpts + ctx.config.main.t
      const tok: string | null = ctx.config.main.token
      if (m === 'a' && n > 1 && tok) return reject(550, '5.7.1', 'x')
    },
  },
})

export const bare = definePlugin({
  name: 'bare',
  config: { file: 'bare.ini', schema: { main: { mode: 'enum:a|b=a', token: 'secret?' } } },
  hooks: {
    rcpt(ctx) {
      const m: 'a' | 'b' = ctx.config.main.mode
      const tok: string | null = ctx.config.main.token
      // @ts-expect-error not in the shape
      ctx.config.main.other
      if (m === 'b' && tok) return reject(550, '5.7.1', 'x')
    },
  },
})

// Any Standard Schema (zod, valibot, arktype) is accepted as is.
declare const zodLike: StandardSchemaV1<unknown, { readonly limit: number }>
export const standard = definePlugin({
  name: 'standard',
  config: { file: 'standard.json', schema: zodLike },
  hooks: {
    connect(ctx) {
      const limit: number = ctx.config.limit
      if (limit < 0) return reject(554, '5.7.1', 'x')
    },
  },
})

export const none = definePlugin({
  name: 'none',
  hooks: {
    connect(ctx) {
      // @ts-expect-error no config declared, so every key is `never`
      ctx.config.anything.length
    },
  },
})
