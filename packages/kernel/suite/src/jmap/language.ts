import type { AccountId, Cancellable } from 'haraka/core'
import { type Locale, matchLocale } from 'haraka/i18n'
import type { AccountLanguages } from '../i18n-server.ts'
import type { JmapPrincipal } from './protocol.ts'
import type { JmapServer } from './server.ts'
import { WEBMAIL_CAPABILITY } from './webmail.ts'

const USING = ['urn:ietf:params:jmap:core', WEBMAIL_CAPABILITY]

/**
 * `WebmailSettings.language` of any account's owner, through the JMAP methods as that owner: the same validation, state
 * and push as the webmail's own save, so every open device of the owner follows a change made elsewhere.
 */
export function accountLanguages(
  server: Pick<JmapServer, 'call'>,
  ownerOf: (account: AccountId, signal?: Cancellable) => Promise<JmapPrincipal | null>,
): AccountLanguages {
  async function run(account: AccountId, call: [string, Record<string, unknown>, string], signal?: Cancellable) {
    const owner = await ownerOf(account, signal)
    if (owner === null) return null
    // the person's own requests may hold every slot of their limit: this is the server asking for itself
    const { methodResponses } = await server.call(owner, { using: USING, methodCalls: [call] }, signal, {
      limited: false,
    })
    return methodResponses[0] as [string, Record<string, unknown>, string]
  }
  return {
    async read(account, signal) {
      const res = await run(
        account,
        ['WebmailSettings/get', { accountId: account, properties: ['language'] }, '0'],
        signal,
      )
      const list = res?.[0] === 'WebmailSettings/get' ? (res[1].list as { language?: string }[]) : []
      const language = list[0]?.language
      return (language === undefined ? undefined : matchLocale(language)) ?? ''
    },
    async write(account, language: '' | Locale, signal) {
      const res = await run(
        account,
        ['WebmailSettings/set', { accountId: account, update: { singleton: { language } } }, '0'],
        signal,
      )
      if (res === null) throw new Error(`no account ${account}`)
      const failure = res[0] === 'error' ? res[1] : (res[1].notUpdated as Record<string, object> | undefined)?.singleton
      if (failure) throw new Error(`the webmail settings were not saved: ${JSON.stringify(failure)}`)
    },
  }
}
