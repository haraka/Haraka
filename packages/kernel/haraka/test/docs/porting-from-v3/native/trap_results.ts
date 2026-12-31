import { definePlugin, reject } from 'haraka'

export const naiveSet = definePlugin({
  name: 'trap_results_set',
  hooks: {
    mail(ctx) {
      ctx.results.add({ pass: 'known' })
    },
  },
})

export const fixedSet = definePlugin({
  name: 'trap_results_set',
  hooks: {
    mail(ctx) {
      ctx.session.results.add(ctx.plugin.name, { pass: 'known' })
    },
  },
})

export const get = definePlugin({
  name: 'trap_results_get',
  hooks: {
    mail(ctx) {
      if (ctx.session.results.has('trap_results_set', 'pass', 'known')) return reject(550, '5.7.1', 'seen before')
    },
  },
})
