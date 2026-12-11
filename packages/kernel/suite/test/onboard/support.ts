import { clientSettings, autoconfigConfigShape } from '#autoconfig'
import { schema } from '@haraka/config/schema'
import type { DnsRecordMap } from 'haraka/core'
import type { Zone, ZoneEntry } from '../../../../../conformance/outbound/fake-dns.ts'
import { type DnsRecord, type OnboardConfig, onboardConfigShape } from '../../src/onboard/index.ts'

type Mutable = { -readonly [K in keyof ZoneEntry]: ZoneEntry[K] extends readonly (infer T)[] | undefined ? T[] : never }

/** Config values through the real schemas, so defaults are the shipped ones. */
export function onboardConfig(overrides: Record<string, Record<string, unknown>> = {}): OnboardConfig {
  const r = schema(onboardConfigShape)['~standard'].validate(overrides)
  if ('issues' in r && r.issues) throw new Error(JSON.stringify(r.issues))
  return (r as { value: OnboardConfig }).value
}

export function client(overrides: Record<string, Record<string, unknown>> = {}, me = 'mail.example.test') {
  const r = schema(autoconfigConfigShape)['~standard'].validate(overrides)
  if ('issues' in r && r.issues) throw new Error(JSON.stringify(r.issues))
  return clientSettings((r as { value: never }).value, me)
}

/** A zone that publishes exactly these records. */
export function zoneOf(records: readonly DnsRecord[], extra: Record<string, ZoneEntry> = {}): Zone {
  const zone: Record<string, Partial<Mutable>> = {}
  const at = (name: string) => {
    zone[name] ??= {}
    return zone[name] as Partial<Mutable>
  }
  for (const r of records) {
    const e = at(r.name)
    switch (r.type) {
      case 'MX': {
        const [p, exchange] = r.value.split(' ')
        e.MX = [...(e.MX ?? []), { priority: Number(p), exchange: exchange as string }]
        break
      }
      case 'SRV': {
        const [priority, weight, port, name] = r.value.split(' ')
        e.SRV = [
          ...(e.SRV ?? []),
          {
            priority: Number(priority),
            weight: Number(weight),
            port: Number(port),
            name: name === '.' ? '' : (name as string),
          },
        ]
        break
      }
      case 'TLSA': {
        const [usage, selector, matchingType, hex] = r.value.split(' ')
        const t: DnsRecordMap['TLSA'] = {
          usage: Number(usage),
          selector: Number(selector),
          matchingType: Number(matchingType),
          data: Buffer.from(hex as string, 'hex'),
        }
        e.TLSA = [...(e.TLSA ?? []), t]
        break
      }
      default:
        ;(e as Record<string, string[]>)[r.type] = [...((e as Record<string, string[]>)[r.type] ?? []), r.value]
    }
  }
  for (const [name, entry] of Object.entries(extra)) Object.assign(at(name), entry)
  return zone as Zone
}
