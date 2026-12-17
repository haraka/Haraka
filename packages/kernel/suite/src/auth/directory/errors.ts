import { HarakaError, type HarakaErrorOptions } from 'haraka/core'

export type DirectoryErrorCode =
  | 'DIRECTORY_CONFLICT'
  | 'DIRECTORY_NOT_FOUND'
  | 'DIRECTORY_INVALID'
  | 'DIRECTORY_IN_USE'
  | 'DIRECTORY_READ_ONLY'
  | 'DIRECTORY_UNAVAILABLE'
  | 'DIRECTORY_SCHEMA'
  | 'DIRECTORY_LIMIT'

export class DirectoryError extends HarakaError<DirectoryErrorCode> {
  constructor(code: DirectoryErrorCode, message: string, options: HarakaErrorOptions = {}) {
    super(code, message, { temporary: code === 'DIRECTORY_UNAVAILABLE', ...options })
  }
}
