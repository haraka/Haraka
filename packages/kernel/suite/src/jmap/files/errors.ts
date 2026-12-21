import { FilesError, type FilesErrorCode } from '#files'
import { MethodError, SetError } from '../errors.ts'

/**
 * The SetError a store refusal becomes on one object of a /set or /copy (docs/reference/files.md has the table).
 * `where` says what the object was doing, which decides what a missing node or a bad parent means.
 */
export function filesSetError(err: unknown, where: 'create' | 'update' | 'destroy'): SetError {
  if (!(err instanceof FilesError)) throw err
  const message = err.message
  switch (err.code as FilesErrorCode) {
    case 'FILES_NO_NODE':
      // a create or a move names a parent that is gone; an update or destroy names a node that is
      return where === 'create'
        ? new SetError('invalidProperties', message, { properties: ['parentId'] })
        : new SetError('notFound', message)
    case 'FILES_NO_PERMISSION':
    case 'FILES_LOCKED':
    case 'FILES_NO_LOCK':
    case 'FILES_PRECONDITION':
      return new SetError('forbidden', message)
    case 'FILES_EXISTS':
      return new SetError('alreadyExists', message, err.existingId ? { existingId: err.existingId } : {})
    case 'FILES_NOT_DIRECTORY':
    case 'FILES_CYCLE':
    case 'FILES_TOO_DEEP':
      return new SetError('invalidProperties', message, { properties: ['parentId'] })
    case 'FILES_IS_DIRECTORY':
      return new SetError('invalidProperties', message, { properties: ['blobId'] })
    case 'FILES_NAME_INVALID':
      return new SetError('invalidProperties', message, { properties: ['name'] })
    case 'FILES_HAS_CHILDREN':
      return new SetError('nodeHasChildren', message)
    case 'FILES_ROLE':
      return err.existingId
        ? new SetError('alreadyExists', message, { existingId: err.existingId })
        : new SetError('forbidden', message)
    case 'FILES_TOO_MANY':
      return err.reason === 'nodes' ? new SetError('overQuota', message) : new SetError('forbidden', message)
    case 'FILES_TOO_BIG':
      return new SetError('tooLarge', message)
    case 'FILES_OVER_QUOTA':
      return new SetError('overQuota', message)
    case 'FILES_BLOB_MISSING':
      return new SetError('blobNotFound', message)
    case 'FILES_UNSUPPORTED':
    case 'FILES_DIGEST':
      return new SetError('invalidProperties', message)
    case 'FILES_BUSY':
      return new SetError('serverUnavailable', message)
    default:
      // FILES_EXPIRED, FILES_CORRUPT and FILES_UNAVAILABLE are not about one object
      throw err
  }
}

/** The method error of a store refusal that concerns the whole call. */
export function filesMethodError(err: unknown): never {
  if (!(err instanceof FilesError)) throw err
  switch (err.code) {
    case 'FILES_NO_NODE':
      throw new MethodError('accountNotSupportedByMethod', err.message)
    case 'FILES_EXPIRED':
      throw new MethodError('cannotCalculateChanges', 'the change log was trimmed')
    case 'FILES_PRECONDITION':
      throw new MethodError('stateMismatch', err.message)
    case 'FILES_BUSY':
      throw new MethodError('serverUnavailable', err.message)
    case 'FILES_TOO_MANY':
      throw new MethodError('requestTooLarge', err.message)
    default:
      throw err
  }
}

/** Runs a read and turns a whole-call store refusal into its method error. */
export async function asMethod<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    return filesMethodError(err)
  }
}
