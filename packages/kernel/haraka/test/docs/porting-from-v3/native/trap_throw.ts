import { definePlugin } from 'haraka'

/** Throws on a message without X-Tag: JSON.parse('') is a SyntaxError. */
export const naive = definePlugin({
  name: 'trap_throw',
  hooks: {
    data_post(ctx) {
      JSON.parse(ctx.headers.first('X-Tag') ?? '')
    },
  },
})

export default definePlugin({
  name: 'trap_throw',
  on_error: 'continue',
  hooks: {
    data_post(ctx) {
      JSON.parse(ctx.headers.first('X-Tag') ?? '')
    },
  },
})
