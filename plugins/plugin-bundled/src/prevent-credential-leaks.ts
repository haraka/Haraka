import { reject } from '@haraka/core'
import { bodyTexts } from './body-text.ts'
import { definePlugin } from './define.ts'

/**
 * Native `prevent_credential_leaks`: refuses a message from a PLAIN/LOGIN-authenticated client whose text holds its own
 * login and password (each text part checked on its own, as v3). The password comes from the session's credential
 * probe; v4 keeps it out of notes, so the v3 file has nothing to compare.
 */
export const preventCredentialLeaksPlugin = definePlugin({
  name: 'prevent_credential_leaks',
  hooks: {
    async data_post(ctx) {
      const probe = ctx.session.credentials
      if (!probe || ctx.txn.body === null) return
      for (const text of await bodyTexts(ctx.txn.body)) {
        if (!probe.appearsIn(text)) continue
        ctx.results.add({ fail: 'credentials' })
        return reject(550, '5.7.1', 'Credential leak detected: never give out your username/password to anyone!')
      }
    },
  },
})
