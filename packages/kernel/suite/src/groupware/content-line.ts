/**
 * The parse tree of iCalendar (RFC 5545) and vCard (RFC 6350, RFC 2426) is jCal (RFC 7265) and jCard (RFC 7095): both
 * RFCs define the mapping exactly, and the JSCalendar `iCalendar` and JSContact `vCardProps` properties already hold
 * jCal/jCard. The stored bytes stay the source of truth; the tree is derived and never written back byte for byte.
 */

/** RFC 7265 §3.4.1.2: lower-case names; multi-valued parameters as arrays. vCard property groups go in `group`. */
export type JCalParameters = { readonly [name: string]: string | readonly string[] }

/** RFC 7265 §3.6 value types, plus `unknown` for x-names and unregistered properties. */
export type JCalValueType =
  | 'binary'
  | 'boolean'
  | 'cal-address'
  | 'date'
  | 'date-time'
  | 'duration'
  | 'float'
  | 'integer'
  | 'period'
  | 'recur'
  | 'text'
  | 'time'
  | 'uri'
  | 'utc-offset'
  | 'unknown'
  | (string & {})

/** A structured value (vCard N/ADR, iCalendar REQUEST-STATUS) is an array; `period` is `[start, end|duration]`. */
export type JCalValue = string | number | boolean | null | readonly JCalValue[] | { readonly [part: string]: JCalValue }

/** `[name, parameters, type, value, ...more values]` (RFC 7265 §3.4). */
export type JCalProperty = readonly [
  name: string,
  parameters: JCalParameters,
  type: JCalValueType,
  ...values: JCalValue[],
]

/** `[name, properties, subcomponents]` (RFC 7265 §3.3). */
export type JCalComponent = readonly [
  name: string,
  properties: readonly JCalProperty[],
  components: readonly JCalComponent[],
]

/** An iCalendar stream: one `vcalendar` component per object resource (RFC 4791 §4.1). */
export type JCal = JCalComponent

/** RFC 7095 §3.3 (same shape as a jCal property; vCard 3.0 values are mapped to their 4.0 types on parse). */
export type JCardProperty = JCalProperty

/** `["vcard", properties]` (RFC 7095 §3.2). */
export type JCard = readonly [name: 'vcard', properties: readonly JCardProperty[]]

/** A parsed vCard and the version it was written in; serialising back uses `version` unless told otherwise. */
export interface VCardDocument {
  readonly version: VCardVersion
  readonly card: JCard
}

export type VCardVersion = '3.0' | '4.0'
