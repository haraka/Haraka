import { CAP } from '../protocol.ts'
import type { MethodSpec } from '../dispatch.ts'
import { fileNodeChanges } from './changes.ts'
import { fileNodeCopy } from './copy.ts'
import { fileNodeGet } from './get.ts'
import { fileNodeQuery, fileNodeQueryChanges } from './query.ts'
import { fileNodeSet, type SetDeps } from './set.ts'

export { sessionFileCapabilities, fileNodeAccountCapability, WRITE_PATH } from './capability.ts'
export { filesState, parseFilesState, quotaState, parseQuotaState } from './state.ts'

/** The FileNode methods (draft-ietf-jmap-filenode-22 §3). */
export function fileNodeMethods(deps: SetDeps): [string, MethodSpec][] {
  const capability = CAP.filenode
  return [
    ['FileNode/get', { capability, handler: fileNodeGet(deps.resolve) }],
    ['FileNode/changes', { capability, handler: fileNodeChanges(deps.resolve) }],
    ['FileNode/set', { capability, handler: fileNodeSet(deps) }],
    ['FileNode/copy', { capability, handler: fileNodeCopy(deps) }],
    ['FileNode/query', { capability, handler: fileNodeQuery(deps.resolve) }],
    ['FileNode/queryChanges', { capability, handler: fileNodeQueryChanges(deps.resolve) }],
  ]
}
