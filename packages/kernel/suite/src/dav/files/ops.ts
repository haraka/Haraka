import type { ApplyOptions } from '#files'
import type { DavPrivilege } from '../privileges.ts'
import { type ErrorContext, fromFilesError } from './errors.ts'
import { type FilesRequest, hrefIn, type Space } from './resolve.ts'

/** The store's options for a write of this request: the lock tokens its `If` header presented, and who asks. */
export const storeOptions = (req: FilesRequest, over: Partial<ApplyOptions> = {}): ApplyOptions => ({
  onExists: 'fail',
  lockTokens: req.tokens,
  origin: req.origin,
  atomic: true,
  signal: req.signal,
  ...over,
})

export interface Failure {
  /** What a refusal is about: the resource and the privilege it lacked. */
  readonly denied: { readonly href: string; readonly privilege: DavPrivilege }
  readonly exists?: 405 | 412
}

/** The error context of a request that works in `space`; hrefs it cannot place fall back to the request URL. */
export function errorContext(req: FilesRequest, space: Space | null, f: Failure): ErrorContext {
  return {
    denied: f.denied,
    exists: f.exists ?? 412,
    hrefOf: async (id) => (space && (await hrefIn(space, id, req.signal))) || req.url.pathname,
  }
}

/** Runs a store call; a `FilesError` leaves as the `DavError` of its wire form. */
export async function mapped<T>(req: FilesRequest, space: Space | null, f: Failure, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    throw await fromFilesError(err, errorContext(req, space, f))
  }
}
