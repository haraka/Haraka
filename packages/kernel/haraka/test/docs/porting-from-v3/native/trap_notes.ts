import { defineNote, definePlugin, reject } from 'haraka'

export const typo = definePlugin({
  name: 'notes_get',
  hooks: {
    rcpt(ctx) {
      if (ctx.session.notes.greted === true) return reject(550, '5.7.1', 'Already greeted')
    },
  },
})

export const byName = definePlugin({
  name: 'notes_get',
  hooks: {
    rcpt(ctx) {
      if (ctx.session.notes.greeted === true) return reject(550, '5.7.1', 'Already greeted')
    },
  },
})

const greeted = defineNote<boolean>('greeted', 'session')

export const typedSet = definePlugin({
  name: 'notes_set',
  hooks: {
    mail(ctx) {
      ctx.session.notes.set(greeted, true)
    },
  },
})

export const typedGet = definePlugin({
  name: 'notes_get',
  hooks: {
    rcpt(ctx) {
      if (ctx.session.notes.get(greeted) === true) return reject(550, '5.7.1', 'Already greeted')
    },
  },
})
