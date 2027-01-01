import { matchLocale } from 'haraka/i18n'
import { isAppearance, knownChoices } from '../webmail/appearance.ts'
import { isLabels, type Labels, knownLabels } from '../webmail/labels.ts'
import { type ImageProxy, minuteLimiter } from '../webmail/image-proxy.ts'
import { type Args, optStrList } from './args.ts'
import type { MethodContext, MethodSpec } from './dispatch.ts'
import { invalidProperties, MethodError } from './errors.ts'
import { singletonMethods } from './objects.ts'
import type { AccountResolver } from './standard.ts'

/** Vendor capability for the webmail's own needs: its settings, kept with the account so they follow the user. */
export const WEBMAIL_CAPABILITY = 'https://harakamail.com/jmap/webmail'

export const REMOTE_IMAGES = ['ask', 'always', 'known'] as const

/**
 * The webmail's per-user settings, a singleton like VacationResponse. `remoteImages`: when a message's remote images
 * load without asking; `remoteImageSenders`: From addresses whose images always load, lower case; `language`: `''` for
 * automatic (the browser's), else a locale with a catalog; `appearance`: the display preferences the person chose (see
 * `src/webmail/appearance.ts`), a key each, so one not yet chosen is absent; a key another version wrote is dropped;
 * `labels`: the name, colour and icon of each label by slug (see `src/webmail/labels.ts`), one patch path each.
 */
export const WEBMAIL_SETTINGS_DEFAULT = {
  id: 'singleton' as const,
  remoteImages: 'ask',
  remoteImageSenders: [] as string[],
  language: '',
  appearance: {} as Record<string, unknown>,
  labels: {} as Labels,
}

const MAX_SENDERS = 1000

function validate(o: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const bad = Object.keys(o).filter((p) => !(p in WEBMAIL_SETTINGS_DEFAULT))
  if (!REMOTE_IMAGES.includes(o.remoteImages as never)) bad.push('remoteImages')
  const senders = o.remoteImageSenders
  const ok =
    Array.isArray(senders) &&
    senders.length <= MAX_SENDERS &&
    senders.every((s) => typeof s === 'string' && s.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(s))
  if (!ok) bad.push('remoteImageSenders')
  if (typeof o.language !== 'string' || (o.language !== '' && matchLocale(o.language) !== o.language))
    bad.push('language')
  if (!isAppearance(o.appearance)) bad.push('appearance')
  if (!isLabels(o.labels)) bad.push('labels')
  if (bad.length) throw invalidProperties(bad)
  return {
    remoteImages: o.remoteImages,
    remoteImageSenders: [...new Set((senders as string[]).map((s) => s.toLowerCase()))],
    language: o.language,
    appearance: knownChoices(o.appearance),
    labels: knownLabels(o.labels as Labels),
  }
}

/** URLs one user may have signed a minute: each is a fetch the server makes for them. */
export const SIGN_PER_MINUTE = 600

/** `WebmailSettings/get|set|changes`, and `ImageProxy/sign` through the webmail's proxy when it runs. */
export function webmailMethods(
  resolve: AccountResolver,
  proxy: () => ImageProxy | undefined,
  opts: { readonly signPerMinute?: number; readonly now?: () => number } = {},
): [string, MethodSpec][] {
  const limited = minuteLimiter(opts.signPerMinute ?? SIGN_PER_MINUTE, opts.now)
  async function sign(args: Args, ctx: MethodContext) {
    const account = await resolve(ctx, String(args.accountId))
    const urls = optStrList(args, 'urls') ?? []
    if (urls.length > ctx.limits.maxObjectsInGet)
      throw new MethodError('requestTooLarge', `more than ${ctx.limits.maxObjectsInGet} urls`)
    // the JMAP form of HTTP 429 for this one method: the other calls of the request still run
    const wait = limited(ctx.principal.username, urls.length)
    if (wait > 0)
      throw new MethodError('rateLimited', `more than ${opts.signPerMinute ?? SIGN_PER_MINUTE} images a minute`, {
        retryAfter: Math.ceil(wait / 1000),
      })
    const p = proxy()
    if (p === undefined) throw new MethodError('serverUnavailable', 'the webmail image proxy is not running')
    return { accountId: account.id, urls: Object.fromEntries(urls.map((u) => [u, p.sign(u)])) }
  }
  return [
    ...singletonMethods('WebmailSettings', WEBMAIL_CAPABILITY, resolve, WEBMAIL_SETTINGS_DEFAULT, validate),
    ['ImageProxy/sign', { capability: WEBMAIL_CAPABILITY, handler: sign }],
  ]
}
