/** RFC 1939 commands, plus CAPA and the response codes of RFC 2449, AUTH (RFC 5034) and STLS (RFC 2595). */
export type Pop3Command =
  | { readonly name: 'USER'; readonly user: string }
  | { readonly name: 'PASS'; readonly password: string }
  | { readonly name: 'APOP' }
  /** `mechanism: null` is a bare `AUTH`: the mechanism list. `initial: ''` is `=`, an empty initial response. */
  | { readonly name: 'AUTH'; readonly mechanism: string | null; readonly initial: string | null }
  | { readonly name: 'CAPA' }
  | { readonly name: 'STLS' }
  /** RFC 6856 §2.1 */
  | { readonly name: 'UTF8' }
  | { readonly name: 'STAT' }
  | { readonly name: 'LIST'; readonly msg: number | null }
  | { readonly name: 'UIDL'; readonly msg: number | null }
  | { readonly name: 'RETR'; readonly msg: number }
  | { readonly name: 'TOP'; readonly msg: number; readonly lines: number }
  | { readonly name: 'DELE'; readonly msg: number }
  | { readonly name: 'NOOP' }
  | { readonly name: 'RSET' }
  | { readonly name: 'QUIT' }
  | { readonly name: 'LAST' }

export type Pop3CommandName = Pop3Command['name']

export interface Pop3ParseError {
  readonly kind: 'unknown-command' | 'syntax'
  /** Upper-cased first word of the line, '' for an empty line. */
  readonly keyword: string
  readonly message: string
}

/** RFC 2449 §8 response codes: RFC 2449 itself (IN-USE, LOGIN-DELAY) and RFC 3206 (SYS/TEMP, SYS/PERM, AUTH). */
export type Pop3ResponseCode = 'IN-USE' | 'LOGIN-DELAY' | 'SYS/TEMP' | 'SYS/PERM' | 'AUTH'

export interface Pop3Reply {
  readonly ok: boolean
  readonly code?: Pop3ResponseCode
  readonly text: string
}
