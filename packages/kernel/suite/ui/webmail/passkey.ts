import {
  type BrowserCredential,
  type CredentialJson,
  credentialJson,
  type LoginOptionsJson,
  requestOptions,
} from '../../src/admin-ui/webauthn.ts'
import { signin } from '../../src/webmail/auth.i18n.ts'

export const passkeysSupported = (): boolean => typeof window.PublicKeyCredential === 'function'

export async function getPasskey(o: LoginOptionsJson): Promise<CredentialJson> {
  const c = await navigator.credentials.get({
    publicKey: requestOptions(o) as unknown as PublicKeyCredentialRequestOptions,
  })
  if (c === null) throw new Error(signin.t('passkey.noneChosen'))
  return credentialJson(c as unknown as BrowserCredential)
}
