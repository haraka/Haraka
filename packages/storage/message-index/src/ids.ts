// The id this package shares with haraka, in a file that imports nothing: haraka's core types re-export it, and a
// browser build that reaches them does not pull in the parser.

declare const brand: unique symbol

/** Content address of stored bytes: lower-case hex sha256 of the bytes exactly as received. */
export type BlobId = string & { readonly [brand]: 'BlobId' }
