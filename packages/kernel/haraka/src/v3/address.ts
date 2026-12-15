import { Address } from '@haraka/email-address'

/**
 * Address shape per plugin (02 §5.4). `modern`: `@haraka/email-address` (`.address` a string). `rfc2821`:
 * `address()` a method, `host` a string. Chosen by a source scan, overridable in config/plugins (`shape=rfc2821`) or in
 * package.json (`"haraka": {"address": "rfc2821"}`).
 */
export type AddressShape = 'modern' | 'rfc2821'

/** address-rfc2821's shape: `address()` is a method; `host` stays a string, as it was there. */
export class LegacyAddress extends Address {
  // @ts-expect-error the method deliberately replaces the inherited getter (02 §5.4)
  address() {
    return Reflect.get(Address.prototype, 'address', this) as string
  }
}

// `.address()` with no `typeof x.address === 'function'` guard anywhere in the source.
const CALLS_ADDRESS = /\.address\(\)/
const GUARDED = /typeof\s+[\w.$]+\.address\s*===?\s*['"]function['"]/

/** 02 §5.4: choose the shape a plugin was written for by scanning its source; an explicit setting wins. */
export function detectShape(source: string, override?: unknown): AddressShape {
  if (override === 'modern' || override === 'rfc2821') return override
  return CALLS_ADDRESS.test(source) && !GUARDED.test(source) ? 'rfc2821' : 'modern'
}

/** Re-shapes one address for a plugin. Cheap when the shape already matches; never mutates the original. */
export function toShape(addr: unknown, shape: AddressShape): unknown {
  if (!(addr instanceof Address)) return addr
  if (shape === 'modern')
    return addr instanceof LegacyAddress ? Object.setPrototypeOf({ ...addr }, Address.prototype) : addr
  if (addr instanceof LegacyAddress) return addr
  return Object.setPrototypeOf({ ...addr }, LegacyAddress.prototype)
}
