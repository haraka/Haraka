import type { JCardProperty } from './content-line.ts'
import type { PatchObject, UTCDateTime } from './jscalendar.ts'

/**
 * JSContact (RFC 9553) with version 2.0 (RFC 9982: `uid` optional) and the vCard conversion properties of RFC 9555
 * §2.15 (`vCardProps`, `vCardParams`, `vCardName`), which keep vCard → JSContact → vCard lossless.
 */
type Vendor = { readonly [vendor: `${string}:${string}`]: unknown }

/** Kept on every object a vCard property converted to (RFC 9555 §2.15.2–3). */
interface FromVCard {
  readonly vCardParams?: { readonly [name: string]: string | readonly string[] }
  readonly vCardName?: string
}

type Contexts<C extends string> = { readonly [K in C | (string & {})]?: true }
type Ids<T> = { readonly [id: string]: T }

export interface CardRelation {
  readonly '@type'?: 'Relation'
  readonly relation?: Contexts<
    | 'acquaintance'
    | 'agent'
    | 'child'
    | 'colleague'
    | 'contact'
    | 'co-resident'
    | 'co-worker'
    | 'crush'
    | 'date'
    | 'emergency'
    | 'friend'
    | 'kin'
    | 'me'
    | 'met'
    | 'muse'
    | 'neighbor'
    | 'parent'
    | 'sibling'
    | 'spouse'
    | 'sweetheart'
  >
}

export type NameComponentKind =
  | 'title'
  | 'given'
  | 'given2'
  | 'surname'
  | 'surname2'
  | 'credential'
  | 'generation'
  | 'separator'

export interface NameComponent extends Vendor {
  readonly '@type'?: 'NameComponent'
  readonly value: string
  readonly kind: NameComponentKind | (string & {})
  readonly phonetic?: string
}

export interface Name extends Vendor, FromVCard {
  readonly '@type'?: 'Name'
  readonly components?: readonly NameComponent[]
  readonly isOrdered?: boolean
  readonly defaultSeparator?: string
  readonly full?: string
  readonly sortAs?: { readonly [kind: string]: string }
  readonly phoneticScript?: string
  readonly phoneticSystem?: 'ipa' | 'jyut' | 'piny' | (string & {})
}

export interface Nickname extends Vendor, FromVCard {
  readonly '@type'?: 'Nickname'
  readonly name: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
}

export interface OrgUnit extends Vendor {
  readonly '@type'?: 'OrgUnit'
  readonly name: string
  readonly sortAs?: string
}

export interface Organization extends Vendor, FromVCard {
  readonly '@type'?: 'Organization'
  readonly name?: string
  readonly units?: readonly OrgUnit[]
  readonly sortAs?: string
  readonly contexts?: Contexts<'private' | 'work'>
}

export interface Pronouns extends Vendor {
  readonly '@type'?: 'Pronouns'
  readonly pronouns: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
}

export interface SpeakToAs extends Vendor {
  readonly '@type'?: 'SpeakToAs'
  readonly grammaticalGender?: 'animate' | 'common' | 'feminine' | 'inanimate' | 'masculine' | 'neuter' | (string & {})
  readonly pronouns?: Ids<Pronouns>
}

export interface Title extends Vendor, FromVCard {
  readonly '@type'?: 'Title'
  readonly name: string
  readonly kind?: 'title' | 'role' | (string & {})
  readonly organizationId?: string
}

export interface EmailAddress extends Vendor, FromVCard {
  readonly '@type'?: 'EmailAddress'
  readonly address: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
  readonly label?: string
}

export interface OnlineService extends Vendor, FromVCard {
  readonly '@type'?: 'OnlineService'
  readonly service?: string
  readonly uri?: string
  readonly user?: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
  readonly label?: string
}

export interface Phone extends Vendor, FromVCard {
  readonly '@type'?: 'Phone'
  readonly number: string
  readonly features?: Contexts<'fax' | 'main-number' | 'mobile' | 'pager' | 'text' | 'textphone' | 'video' | 'voice'>
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
  readonly label?: string
}

export interface LanguagePref extends Vendor, FromVCard {
  readonly '@type'?: 'LanguagePref'
  readonly language: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
}

export interface SchedulingAddress extends Vendor, FromVCard {
  readonly '@type'?: 'SchedulingAddress'
  readonly uri: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
  readonly label?: string
}

export type AddressComponentKind =
  | 'apartment'
  | 'block'
  | 'building'
  | 'country'
  | 'direction'
  | 'district'
  | 'floor'
  | 'landmark'
  | 'locality'
  | 'name'
  | 'number'
  | 'postcode'
  | 'postOfficeBox'
  | 'region'
  | 'room'
  | 'separator'
  | 'subdistrict'

export interface AddressComponent extends Vendor {
  readonly '@type'?: 'AddressComponent'
  readonly value: string
  readonly kind: AddressComponentKind | (string & {})
  readonly phonetic?: string
}

export interface Address extends Vendor, FromVCard {
  readonly '@type'?: 'Address'
  readonly components?: readonly AddressComponent[]
  readonly isOrdered?: boolean
  readonly countryCode?: string
  readonly coordinates?: string
  readonly timeZone?: string
  readonly contexts?: Contexts<'billing' | 'delivery' | 'private' | 'work'>
  readonly full?: string
  readonly defaultSeparator?: string
  readonly pref?: number
  readonly phoneticScript?: string
  readonly phoneticSystem?: 'ipa' | 'jyut' | 'piny' | (string & {})
}

/** RFC 9553 §1.4.4: the shape of Calendar, CryptoKey, Directory, Link and Media. */
interface Resource<T extends string, K extends string> extends Vendor, FromVCard {
  readonly '@type'?: T
  readonly kind?: K | (string & {})
  readonly uri: string
  readonly mediaType?: string
  readonly contexts?: Contexts<'private' | 'work'>
  readonly pref?: number
  readonly label?: string
}

export interface ContactCalendar extends Resource<'Calendar', 'calendar' | 'freeBusy'> {}
export interface CryptoKey extends Resource<'CryptoKey', never> {}
export interface Directory extends Resource<'Directory', 'directory' | 'entry'> {
  readonly listAs?: number
}
export interface ContactLink extends Resource<'Link', 'contact'> {}
export interface Media extends Resource<'Media', 'photo' | 'sound' | 'logo'> {
  /** JMAP Contacts (RFC 9610 §3.1): a blob in the account instead of `uri`. */
  readonly blobId?: string
}

export interface PartialDate {
  readonly '@type'?: 'PartialDate'
  readonly year?: number
  readonly month?: number
  readonly day?: number
  readonly calendarScale?: string
}

export interface Timestamp {
  readonly '@type': 'Timestamp'
  readonly utc: UTCDateTime
}

export interface Anniversary extends Vendor, FromVCard {
  readonly '@type'?: 'Anniversary'
  readonly kind: 'birth' | 'death' | 'wedding' | (string & {})
  readonly date: PartialDate | Timestamp
  readonly place?: Address
}

export interface Author {
  readonly '@type'?: 'Author'
  readonly name?: string
  readonly uri?: string
}

export interface Note extends Vendor, FromVCard {
  readonly '@type'?: 'Note'
  readonly note: string
  readonly created?: UTCDateTime
  readonly author?: Author
}

export interface PersonalInfo extends Vendor, FromVCard {
  readonly '@type'?: 'PersonalInfo'
  readonly kind: 'expertise' | 'hobby' | 'interest' | (string & {})
  readonly value: string
  readonly level?: 'high' | 'low' | 'medium' | (string & {})
  readonly listAs?: number
  readonly label?: string
}

export type CardKind = 'individual' | 'group' | 'org' | 'location' | 'device' | 'application'

export interface Card extends Vendor {
  readonly '@type': 'Card'
  /** `2.0` when written by us; `1.0` cards read from JMAP clients are accepted. */
  readonly version: '1.0' | '2.0'
  readonly created?: UTCDateTime
  readonly kind?: CardKind | (string & {})
  readonly language?: string
  /** Group cards: member uids. */
  readonly members?: { readonly [uid: string]: true }
  readonly prodId?: string
  readonly relatedTo?: { readonly [uid: string]: CardRelation }
  /** Optional from version 2.0 (RFC 9982). The store's UID rule uses the vCard UID, or the object name without one. */
  readonly uid?: string
  readonly updated?: UTCDateTime
  readonly name?: Name
  readonly nicknames?: Ids<Nickname>
  readonly organizations?: Ids<Organization>
  readonly speakToAs?: SpeakToAs
  readonly titles?: Ids<Title>
  readonly emails?: Ids<EmailAddress>
  readonly onlineServices?: Ids<OnlineService>
  readonly phones?: Ids<Phone>
  readonly preferredLanguages?: Ids<LanguagePref>
  readonly calendars?: Ids<ContactCalendar>
  readonly schedulingAddresses?: Ids<SchedulingAddress>
  readonly addresses?: Ids<Address>
  readonly cryptoKeys?: Ids<CryptoKey>
  readonly directories?: Ids<Directory>
  readonly links?: Ids<ContactLink>
  readonly media?: Ids<Media>
  /** Language tag → patch of the localised values. */
  readonly localizations?: { readonly [language: string]: PatchObject }
  readonly anniversaries?: Ids<Anniversary>
  readonly keywords?: { readonly [keyword: string]: true }
  readonly notes?: Ids<Note>
  readonly personalInfo?: Ids<PersonalInfo>
  /** vCard properties without a JSContact form, in jCard (RFC 9555 §2.15.1). */
  readonly vCardProps?: readonly JCardProperty[]
}
