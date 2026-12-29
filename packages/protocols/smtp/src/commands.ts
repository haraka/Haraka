import type { EsmtpParams } from './protocol.ts'

/**
 * A reverse- or forward-path as parsed, before address-object construction. `raw` excludes the angle brackets.
 * The null path `<>` has `raw === ''`.
 */
export interface SmtpPath {
  readonly raw: string
  /** RFC 6531: the path contains UTF-8 (needs SMTPUTF8 on MAIL). */
  readonly utf8: boolean
}

export type SmtpCommand =
  /** `invalid`: the name is not a host name or address literal (RFC 5321 §4.1.1.1). */
  | { readonly verb: 'HELO' | 'EHLO' | 'LHLO'; readonly host: string; readonly invalid?: true }
  | { readonly verb: 'MAIL'; readonly from: SmtpPath; readonly params: EsmtpParams }
  | { readonly verb: 'RCPT'; readonly to: SmtpPath; readonly params: EsmtpParams }
  | { readonly verb: 'DATA' }
  /** RFC 3030 CHUNKING. */
  | { readonly verb: 'BDAT'; readonly size: number; readonly last: boolean }
  | { readonly verb: 'RSET' }
  | { readonly verb: 'NOOP'; readonly argument: string }
  | { readonly verb: 'QUIT' }
  /** `smtputf8`: the client accepts UTF-8 in the reply (RFC 6531 §3.7.4.2). */
  | { readonly verb: 'VRFY' | 'EXPN'; readonly argument: string; readonly smtputf8?: true }
  | { readonly verb: 'HELP'; readonly argument: string }
  | { readonly verb: 'STARTTLS' }
  /** `initialResponse` is base64 as sent; `=` is the empty initial response (RFC 4954). */
  | { readonly verb: 'AUTH'; readonly mechanism: string; readonly initialResponse: string | null }
  /** Everything else (XCLIENT, plugin verbs); goes to `unrecognized_command`. */
  | { readonly verb: 'UNKNOWN'; readonly name: string; readonly rest: string }

export type SmtpVerb = SmtpCommand['verb']
