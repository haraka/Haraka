import { defineCheck } from 'haraka'

export const c = defineCheck({
  name: 'c',
  phase: 'rcpt',
  needs: [],
  // @ts-expect-error unknown finding value
  defaults: { 'mfrom=bogus': 'reject' },
  run() {
    return { mfrom: 'fail' as 'pass' | 'fail' }
  },
})

export const mime = defineCheck({
  name: 'mime',
  phase: 'data_post',
  needs: ['mime', 'headers'],
  async run(ctx, { mime, headers }) {
    const tree = await ctx.txn.body?.mime()
    return { parts: mime.root.children.length + (tree ? 0 : 1), subject: headers.has('subject') }
  },
})

// @ts-expect-error `nope` is not a need
export const badNeed = defineCheck({ name: 'n', phase: 'mail', needs: ['nope'], run: () => ({}) })
