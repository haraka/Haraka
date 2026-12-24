import {
  type BrowserCredential,
  type CredentialJson,
  creationOptions,
  credentialJson,
  type LoginOptionsJson,
  type RegisterOptionsJson,
  requestOptions,
} from '../../src/admin-ui/webauthn.ts'
import { adminCore } from './core.i18n.ts'

export const passkeysSupported = (): boolean => typeof window.PublicKeyCredential === 'function'

export async function getPasskey(o: LoginOptionsJson): Promise<CredentialJson> {
  const c = await navigator.credentials.get({
    publicKey: requestOptions(o) as unknown as PublicKeyCredentialRequestOptions,
  })
  if (c === null) throw new Error(adminCore.t('passkey.noneChosen'))
  return credentialJson(c as unknown as BrowserCredential)
}

export async function createPasskey(o: RegisterOptionsJson): Promise<CredentialJson> {
  const c = await navigator.credentials.create({
    publicKey: creationOptions(o) as unknown as PublicKeyCredentialCreationOptions,
  })
  if (c === null) throw new Error(adminCore.t('passkey.noneCreated'))
  return credentialJson(c as unknown as BrowserCredential)
}
