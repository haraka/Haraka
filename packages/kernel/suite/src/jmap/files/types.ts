/** draft-ietf-jmap-filenode-22. Experimental: the wire shape follows this revision. */

export const FILENODE_DRAFT_REVISION = 22

export type Id = string
/** RFC 8620 §1.4: `2026-11-18T09:30:00.25Z`, UTC, upper-case `T` and `Z`. */
export type UTCDate = string

/** Types this server lets a client create (D22 §2.1 `supportedNodeTypes`). `SymLink` is not offered. */
export type FileNodeType = 'File' | 'Directory'

/** D22 §3.1.2. */
export interface FileNodeRights {
  readonly mayRead: boolean
  readonly mayAddChildren: boolean
  readonly mayRename: boolean
  readonly mayDelete: boolean
  readonly mayModifyContent: boolean
  readonly mayShare: boolean
}

/** Principal id (`jmapPrincipalId`, `jmap/sharing.ts:106`) to rights. */
export type FileNodeShareWith = Readonly<Record<Id, FileNodeRights>>

/** D22 §2.1 account capability. */
export interface FileNodeAccountCapability {
  readonly maxFileNodeDepth: number | null
  readonly maxSizeFileNodeName: number
  readonly forbiddenNameChars: string | null
  readonly supportedNodeTypes: readonly string[]
  readonly fileNodeQuerySortOptions: readonly string[]
  readonly mayCreateTopLevelFileNode: boolean
  readonly webTrashUrl: string | null
  readonly caseInsensitiveNames: boolean
  readonly webUrlTemplate: string | null
  readonly webWriteUrlTemplate: string | null
}

/** Session-level value of `CAP.filenodeDraft`. */
export interface FileNodeDraftCapability {
  readonly draft: 'draft-ietf-jmap-filenode'
  readonly revision: number
  readonly experimental: true
}

/** Where a node was before it was moved into the trash Directory; vendor property, server-set. */
export interface TrashedFrom {
  readonly parentId: Id | null
  readonly name: string
  readonly at: UTCDate
}

interface FileNodeBase {
  readonly id: Id
  readonly parentId: Id | null
  readonly name: string
  /** Null only on a Directory the user can discover but not read (D22 §6). */
  readonly created: UTCDate | null
  readonly modified: UTCDate | null
  readonly accessed: UTCDate | null
  readonly changed: UTCDate | null
  /** Vendor property: present only when named in `properties`. */
  readonly 'harakamail.com:trashedFrom'?: TrashedFrom | null
}

export interface FileNodeFile extends FileNodeBase {
  readonly '@type': 'File'
  readonly blobId: Id
  readonly size: number
  readonly mediaType: string
  readonly executable: boolean
}

export interface FileNodeDirectory extends FileNodeBase {
  readonly '@type': 'Directory'
  readonly isSubscribed: boolean
  readonly myRights: FileNodeRights
  /** Null when the user lacks `mayShare` or nothing is shared. */
  readonly shareWith: FileNodeShareWith | null
  /** Null for a Directory without a role, and for a Directory the user cannot read. Only `trash` exists. */
  readonly role: string | null
}

/** What `/get` returns; `@type` and `id` are always present, other keys only if requested and defined for the type. */
export type FileNode = FileNodeFile | FileNodeDirectory

/** Properties a client may send in a `create` entry. */
export interface FileNodeCreateFile {
  readonly '@type': 'File'
  readonly parentId: Id | null
  readonly name: string
  readonly blobId: Id
  readonly size?: number
  readonly mediaType?: string | null
  readonly executable?: boolean | null
  readonly created?: UTCDate | null
  readonly modified?: UTCDate | null
  readonly accessed?: UTCDate | null
}

export interface FileNodeCreateDirectory {
  readonly '@type': 'Directory'
  readonly parentId: Id | null
  readonly name: string
  readonly isSubscribed?: boolean | null
  readonly shareWith?: FileNodeShareWith | null
  readonly role?: string | null
  readonly created?: UTCDate | null
  readonly modified?: UTCDate | null
  readonly accessed?: UTCDate | null
}

export type FileNodeCreate = FileNodeCreateFile | FileNodeCreateDirectory

/** RFC 8620 §5.3 PatchObject: keys are JSON pointers without the leading `/`. `@type` may not change. */
export type FileNodePatch = Readonly<Record<string, unknown>>

export const FILENODE_COMMON_PROPERTIES = [
  '@type',
  'id',
  'parentId',
  'name',
  'created',
  'modified',
  'accessed',
  'changed',
] as const
export const FILENODE_FILE_PROPERTIES = ['blobId', 'size', 'mediaType', 'executable'] as const
export const FILENODE_DIRECTORY_PROPERTIES = ['isSubscribed', 'myRights', 'shareWith', 'role'] as const
export const FILENODE_VENDOR_PROPERTIES = ['harakamail.com:trashedFrom'] as const

/** SetError `type` values this feature adds to `jmap/errors.ts` `SetErrorType`. */
export type FileNodeSetErrorType = 'nodeHasChildren'

export type OnExists = 'replace' | 'rename' | null

// ---- /get, /changes -------------------------------------------------------------------------------------------

export interface FileNodeGetArgs {
  readonly accountId: Id
  readonly ids: readonly Id[] | null
  readonly properties?: readonly string[] | null
  readonly fetchParents?: boolean
}

export interface FileNodeGetResponse {
  readonly accountId: Id
  readonly state: string
  readonly list: readonly FileNode[]
  readonly notFound: readonly Id[]
}

export interface FileNodeChangesArgs {
  readonly accountId: Id
  readonly sinceState: string
  readonly maxChanges?: number | null
}

export interface FileNodeChangesResponse {
  readonly accountId: Id
  readonly oldState: string
  readonly newState: string
  readonly hasMoreChanges: boolean
  readonly created: readonly Id[]
  readonly updated: readonly Id[]
  readonly destroyed: readonly Id[]
}

// ---- /set, /copy ----------------------------------------------------------------------------------------------

export interface FileNodeSetArgs {
  readonly accountId: Id
  readonly ifInState?: string | null
  readonly create?: Readonly<Record<string, FileNodeCreate>> | null
  readonly update?: Readonly<Record<Id, FileNodePatch>> | null
  readonly destroy?: readonly Id[] | null
  readonly onDestroyRemoveChildren?: boolean
  readonly onExists?: OnExists
  readonly compareCaseInsensitively?: boolean
}

/** A SetError as it travels (RFC 8620 §5.3, D22 §3.4). */
export interface FileNodeSetError {
  readonly type: string
  readonly description?: string
  /** `invalidProperties` */
  readonly properties?: readonly string[]
  /** `alreadyExists` */
  readonly existingId?: Id
  /** `blobNotFound`: the blob ids that were not found */
  readonly notFound?: readonly Id[]
}

export interface FileNodeSetResponse {
  readonly accountId: Id
  readonly oldState: string
  readonly newState: string
  readonly created: Readonly<Record<string, Partial<FileNode> & { readonly id: Id }>> | null
  readonly updated: Readonly<Record<Id, Partial<FileNode> | null>> | null
  readonly destroyed: readonly Id[] | null
  readonly notCreated: Readonly<Record<string, FileNodeSetError>> | null
  readonly notUpdated: Readonly<Record<Id, FileNodeSetError>> | null
  readonly notDestroyed: Readonly<Record<Id, FileNodeSetError>> | null
}

/** One `create` entry of `/copy`: the source `id` and the overrides of §6.4. */
export interface FileNodeCopyCreate {
  readonly id: Id
  readonly parentId: Id | null
  readonly name?: string
  readonly mediaType?: string | null
  readonly executable?: boolean | null
  readonly created?: UTCDate | null
  readonly modified?: UTCDate | null
  readonly accessed?: UTCDate | null
}

export interface FileNodeCopyArgs {
  readonly fromAccountId: Id
  readonly ifFromInState?: string | null
  readonly accountId: Id
  readonly ifInState?: string | null
  readonly create: Readonly<Record<string, FileNodeCopyCreate>>
  readonly onSuccessDestroyOriginal?: boolean
  readonly destroyFromIfInState?: string | null
  readonly onDestroyRemoveChildren?: boolean
  readonly onExists?: OnExists
  readonly compareCaseInsensitively?: boolean
}

export interface FileNodeCopyResponse {
  readonly fromAccountId: Id
  readonly accountId: Id
  readonly oldState: string
  readonly newState: string
  readonly created: FileNodeSetResponse['created']
  readonly notCreated: FileNodeSetResponse['notCreated']
  /** D22 §3.5: nodes destroyed by `onExists: "replace"` in the destination account. */
  readonly destroyed: readonly Id[] | null
}

// ---- /query, /queryChanges ------------------------------------------------------------------------------------

/** D22 §3.6.1. Every key is optional; all given keys must match. */
export interface FileNodeFilterCondition {
  readonly isTopLevel?: boolean
  readonly parentId?: Id
  readonly ancestorId?: Id
  readonly descendantId?: Id
  /** Matches `@type`. */
  readonly nodeType?: string
  readonly role?: string
  readonly hasAnyRole?: boolean
  readonly blobId?: Id
  readonly isExecutable?: boolean
  readonly createdBefore?: UTCDate
  readonly createdAfter?: UTCDate
  readonly modifiedBefore?: UTCDate
  readonly modifiedAfter?: UTCDate
  readonly accessedBefore?: UTCDate
  readonly accessedAfter?: UTCDate
  readonly minSize?: number
  /** Exclusive upper bound (D22 §3.6.1). */
  readonly maxSize?: number
  readonly name?: string
  readonly nameMatch?: string
  readonly mediaType?: string
  readonly mediaTypeMatch?: string
  /** Not supported here: `unsupportedFilter`. */
  readonly body?: string
  readonly text?: string
}

export interface FileNodeFilterOperator {
  readonly operator: 'AND' | 'OR' | 'NOT'
  readonly conditions: readonly FileNodeFilter[]
}

export type FileNodeFilter = FileNodeFilterCondition | FileNodeFilterOperator

export type FileNodeSortProperty = 'id' | 'name' | 'tree' | 'nodeType' | 'size' | 'mediaType' | 'created' | 'modified'

export interface FileNodeComparator {
  readonly property: FileNodeSortProperty
  readonly isAscending?: boolean
  /** `i;ascii-casemap` (default) or `i;unicode-casemap`. */
  readonly collation?: string
}

export interface FileNodeQueryArgs {
  readonly accountId: Id
  readonly filter?: FileNodeFilter | null
  readonly sort?: readonly FileNodeComparator[] | null
  readonly position?: number
  readonly anchor?: Id | null
  readonly anchorOffset?: number
  readonly limit?: number | null
  readonly calculateTotal?: boolean
  /** D22 §3.6: top-level nodes are depth 0; null = no limit. */
  readonly depth?: number | null
}

export interface FileNodeQueryResponse {
  readonly accountId: Id
  readonly queryState: string
  readonly canCalculateChanges: boolean
  readonly position: number
  readonly ids: readonly Id[]
  readonly total?: number
  readonly limit?: number
}

export interface FileNodeQueryChangesArgs {
  readonly accountId: Id
  readonly filter?: FileNodeFilter | null
  readonly sort?: readonly FileNodeComparator[] | null
  readonly sinceQueryState: string
  readonly maxChanges?: number | null
  readonly upToId?: Id | null
  readonly calculateTotal?: boolean
  readonly depth?: number | null
}

export interface FileNodeQueryChangesResponse {
  readonly accountId: Id
  readonly oldQueryState: string
  readonly newQueryState: string
  readonly total?: number
  readonly removed: readonly Id[]
  readonly added: readonly { readonly id: Id; readonly index: number }[]
}

// ---- Direct HTTP Write (D22 §5.2) -----------------------------------------------------------------------------

export interface FileNodeWriteResponse {
  readonly blobId: Id
  readonly size: number
  readonly mediaType: string
  /** One member per digest algorithm asked for with `Want-Repr-Digest`: `digest:sha-256`. */
  readonly [digest: `digest:${string}`]: string
}

// ---- Quota (RFC 9425 §4.1) objects for files ------------------------------------------------------------------

export type FileQuotaId = 'storage' | 'filenodes'
