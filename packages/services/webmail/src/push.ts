import type { JmapClient } from './jmap/client.ts'
import { JmapError } from './jmap/client.ts'
import type { Id, SetResponse, StateChange } from './jmap/types.ts'

/** RFC 9749: the server's VAPID public key, base64url, or null when it offers none. */
export function vapidKey(client: JmapClient): string | null {
  if (!client.hasCapability('urn:ietf:params:jmap:webpush-vapid')) return null
  const cap = client.session.capabilities['urn:ietf:params:jmap:webpush-vapid'] as { applicationServerKey?: string }
  return cap.applicationServerKey ?? null
}

/** The browser's subscription (`PushSubscription.toJSON()`). */
export interface BrowserSubscription {
  readonly endpoint: string
  readonly keys: { readonly p256dh: string; readonly auth: string }
}

/** Registers the browser's push endpoint with the JMAP server (RFC 8620 §7.2); returns the PushSubscription id. */
export async function registerPush(client: JmapClient, sub: BrowserSubscription, deviceClientId: string): Promise<Id> {
  // PushSubscription is not per account (RFC 8620 §7.2): a present-but-undefined accountId stops the client adding
  // one and is dropped from the JSON.
  const res = await client.call<SetResponse<{ id: Id }>>('PushSubscription/set', {
    accountId: undefined,
    create: { p: { deviceClientId, url: sub.endpoint, keys: sub.keys, types: ['Email'] } },
  })
  const created = res.created?.p
  if (!created) {
    const err = res.notCreated?.p
    throw new JmapError(err?.type ?? 'serverFail', err?.description ?? 'The server refused the push subscription')
  }
  return created.id
}

/** Completes the subscription with the code the server pushed (RFC 8620 §7.2.2). */
export async function verifyPush(client: JmapClient, id: Id, code: string): Promise<void> {
  const res = await client.call<SetResponse<unknown>>('PushSubscription/set', {
    accountId: undefined,
    update: { [id]: { verificationCode: code } },
  })
  const err = res.notUpdated?.[id]
  if (err !== undefined) throw new JmapError(err.type, err.description ?? err.type)
}

export type PushAction =
  | { readonly kind: 'verify'; readonly id: Id; readonly code: string }
  | { readonly kind: 'notify'; readonly title: string; readonly body: string; readonly url: string }

/**
 * What the service worker does with a push payload: a PushVerification goes to an open page to finish the
 * subscription; a StateChange with Email changes becomes a "New mail" notification that opens the inbox.
 */
export function pushAction(payload: string, appUrl: string): PushAction | null {
  let data: unknown
  try {
    data = JSON.parse(payload)
  } catch {
    return null
  }
  if (typeof data !== 'object' || data === null) return null
  const d = data as {
    '@type'?: string
    pushSubscriptionId?: string
    verificationCode?: string
    changed?: StateChange['changed']
  }
  if (d['@type'] === 'PushVerification' && d.pushSubscriptionId && d.verificationCode)
    return { kind: 'verify', id: d.pushSubscriptionId, code: d.verificationCode }
  if (d['@type'] === 'StateChange' && Object.values(d.changed ?? {}).some((types) => 'Email' in types))
    return { kind: 'notify', title: 'New mail', body: 'You have new messages', url: `${appUrl}#/` }
  return null
}
