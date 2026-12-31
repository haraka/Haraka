import type { ConfigLoader } from '@haraka/config/schema'
import { schema } from '@haraka/config/schema'

/** `[listener]` keys of a service's ini: an address, or empty for off. */
const keyed = (listener: Readonly<Record<string, string>>) =>
  Object.entries(listener).map(([name, address]) => `${name} ${address === '' ? 'off' : address}`)

/** The suite's listeners no `[listener:<name>]` section configures (`PackageExtension.listeners`). */
export async function suiteListeners(service: string, loader: ConfigLoader): Promise<readonly string[]> {
  if (service === 'imap') {
    const { imapConfigShape } = await import('#imap/config')
    return keyed((await loader.load('imap.ini', schema(imapConfigShape))).current().value.listener)
  }
  if (service === 'pop3') {
    const { pop3ConfigShape } = await import('#pop3/config')
    return keyed((await loader.load('pop3.ini', schema(pop3ConfigShape))).current().value.listener)
  }
  if (service === 'managesieve') {
    const raw = ((await loader.raw('managesieve.ini', 'ini')) ?? {}) as Record<string, unknown>
    if (raw['listener:managesieve'] !== undefined) return []
    const { DEFAULT_LISTEN } = await import('#managesieve/service')
    return [`managesieve ${DEFAULT_LISTEN.host}:${DEFAULT_LISTEN.port}`]
  }
  return []
}
