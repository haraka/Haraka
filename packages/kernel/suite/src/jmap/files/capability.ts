import { FORBIDDEN_NAME_CHARS, MAX_DEPTH, MAX_NAME_BYTES } from '#files'
import { CAP } from '../protocol.ts'
import { FILENODE_DRAFT_REVISION, type FileNodeAccountCapability, type FileNodeDraftCapability } from './types.ts'

export const FILENODE_SORT_PROPERTIES = [
  'id',
  'name',
  'tree',
  'nodeType',
  'size',
  'mediaType',
  'created',
  'modified',
] as const

/** Where a client may `PUT` new content (D22 §5); `{id}` is the only variable. */
export const WRITE_PATH = '/jmap/files/write'

export const draftCapability: FileNodeDraftCapability = {
  draft: 'draft-ietf-jmap-filenode',
  revision: FILENODE_DRAFT_REVISION,
  experimental: true,
}

/** D22 §2.1 account capability. `base` is the origin the session's other URLs use. */
export function fileNodeAccountCapability(o: {
  readonly mayCreateTopLevel: boolean
  readonly base: string
}): FileNodeAccountCapability {
  return {
    maxFileNodeDepth: MAX_DEPTH,
    maxSizeFileNodeName: MAX_NAME_BYTES,
    forbiddenNameChars: FORBIDDEN_NAME_CHARS,
    supportedNodeTypes: ['Directory', 'File'],
    fileNodeQuerySortOptions: FILENODE_SORT_PROPERTIES,
    mayCreateTopLevelFileNode: o.mayCreateTopLevel,
    webTrashUrl: null,
    caseInsensitiveNames: true,
    webUrlTemplate: null,
    webWriteUrlTemplate: `${o.base}${WRITE_PATH}/{id}`,
  }
}

/** Session-level capabilities for files. */
export const sessionFileCapabilities = () => ({ [CAP.filenode]: {}, [CAP.filenodeDraft]: draftCapability })
