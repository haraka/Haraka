import type { FilesToken } from '#files'

/**
 * FileNode state: the account's change token with an `f` prefix, so it never parses as a mail MODSEQ or a groupware
 * (`g`) token.
 */
export const filesState = (token: FilesToken): string => `f${token}`

export function parseFilesState(state: string): FilesToken | null {
  return /^f(0|[1-9]\d{0,18})$/.test(state) ? BigInt(state.slice(1)) : null
}

/**
 * The Quota state of an account with files: the mail state and the files state, so a file change moves it. Without
 * files it stays the plain mail state.
 */
export const quotaState = (mail: bigint | null, files: FilesToken | null): string =>
  files === null ? String(mail ?? 0n) : `${mail ?? 0n}.${filesState(files)}`

export function parseQuotaState(state: string): { readonly mail: bigint; readonly files: FilesToken | null } | null {
  const m = /^(0|[1-9]\d{0,18})(?:\.(f(?:0|[1-9]\d{0,18})))?$/.exec(state)
  if (!m) return null
  return { mail: BigInt(m[1] as string), files: m[2] === undefined ? null : (parseFilesState(m[2]) as FilesToken) }
}
