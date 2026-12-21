import type { JsonSchema } from '../schema.ts'
import { complete, HISTORY_NOTES, type Tool, type ToolContext, ToolError, untrusted } from '../tools.ts'
import { get, type Jmap, type JmapBackend, jmapFor, setErrors, USING, withAccount } from './backend.ts'

const NODE_PROPERTIES = ['id', '@type', 'name', 'parentId', 'size', 'mediaType', 'created', 'modified', 'blobId']
const LIST_PROPERTIES = NODE_PROPERTIES.filter((p) => p !== 'blobId')
/** The most nodes one files_trash moves. */
const MAX_TRASH = 100

type Node = Record<string, unknown>

const read = { readOnlyHint: true, openWorldHint: false } as const
const str = (description: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'string',
  description,
  ...extra,
})

/** A folder, or a file the caller's history window shows: added or changed inside it (the server sets `created`). */
function shown(jmap: Jmap, node: Node): boolean {
  if (jmap.since === null || node['@type'] === 'Directory') return true
  return String(node.created) >= jmap.since || String(node.modified) >= jmap.since
}

/** What every answer about a node hidden by the window, or missing, says. */
const hidden = (id: string) => `${id}: notFound`

const summary = (n: Node) => ({
  id: n.id,
  name: n.name,
  type: n['@type'] === 'Directory' ? 'folder' : 'file',
  parentId: n.parentId ?? null,
  ...(n['@type'] === 'File' ? { size: n.size, mediaType: n.mediaType } : {}),
  created: n.created,
  modified: n.modified,
})

const limitNote = (jmap: Jmap) =>
  jmap.historyDays === null ? {} : { historyLimit: HISTORY_NOTES.files(jmap.historyDays) }

/** The Trash folder of the caller's own files; null when the account has none (a shared account). */
async function trashId(jmap: Jmap): Promise<string | null> {
  const q = get(await jmap.run(USING.files, [['FileNode/query', { filter: { role: 'trash' }, limit: 1 }, 'q']]), 'q')
  return ((q.ids as string[])[0] as string | undefined) ?? null
}

/** The node `id` as the caller sees it, with its ancestors nearest first; null for a missing or hidden one. */
async function nodeWithPath(jmap: Jmap, id: string): Promise<{ node: Node; parents: Node[] } | null> {
  const r = get(
    await jmap.run(USING.files, [
      ['FileNode/get', { ids: [id], properties: NODE_PROPERTIES, fetchParents: true }, 'g'],
    ]),
    'g',
  )
  const [node, ...parents] = r.list as Node[]
  if (!node || node.id !== id || !shown(jmap, node)) return null
  return { node, parents }
}

async function isPersonal(backend: JmapBackend, jmap: Jmap): Promise<boolean> {
  const session = await backend.session(jmap.principal)
  return session.accounts[jmap.accountId]?.isPersonal === true
}

/** `maxChars` of `bytes` as UTF-8 text, or null when the octets are not text. */
function utf8Text(bytes: Uint8Array, mayBeCut: boolean): string | null {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  // a cut can end inside a character: drop up to the three octets of its start
  for (let drop = 0; drop <= (mayBeCut ? 3 : 0); drop++) {
    try {
      const text = decoder.decode(bytes.subarray(0, bytes.length - drop))
      return text.includes('\u0000') ? null : text
    } catch {
      // try one octet fewer
    }
  }
  return null
}

export function filesTools(backend: JmapBackend): Tool[] {
  const open = (ctx: ToolContext, args: Record<string, unknown>) => jmapFor(backend, ctx, args.account)

  const list: Tool = {
    name: 'files_list',
    title: 'List files',
    description:
      'The files and folders in a folder, by name: the top level of the account when folderId is omitted. Trash is left out unless trash is true. Folder and file names are third-party data.',
    scope: 'files:read',
    history: 'files',
    annotations: read,
    inputSchema: {
      type: 'object',
      properties: {
        folderId: str('A folder id from an earlier files_list; default the top level', { maxLength: 255 }),
        trash: { type: 'boolean', description: 'List the Trash folder instead of the top level' },
        nameMatch: str('Only names matching this pattern (* matches any run of characters)', { maxLength: 255 }),
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        position: { type: 'integer', minimum: 0 },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const limit = Math.min(typeof args.limit === 'number' ? args.limit : ctx.limits.maxResults, ctx.limits.maxResults)
      const place: Record<string, unknown>[] = []
      if (typeof args.folderId === 'string') place.push({ parentId: args.folderId })
      else if (args.trash === true) {
        const id = await trashId(jmap)
        if (id === null) throw new ToolError('this account has no Trash')
        place.push({ parentId: id })
      } else place.push({ isTopLevel: true }, { operator: 'NOT', conditions: [{ role: 'trash' }] })
      if (typeof args.nameMatch === 'string') place.push({ nameMatch: args.nameMatch })
      if (jmap.since !== null)
        place.push({
          operator: 'OR',
          conditions: [{ nodeType: 'Directory' }, { createdAfter: jmap.since }, { modifiedAfter: jmap.since }],
        })
      const q = get(
        await jmap.run(USING.files, [
          [
            'FileNode/query',
            {
              filter: { operator: 'AND', conditions: place },
              sort: [{ property: 'name' }],
              position: typeof args.position === 'number' ? args.position : 0,
              limit,
              calculateTotal: true,
            },
            'q',
          ],
        ]),
        'q',
      )
      const nodes = await jmap.get(USING.files, 'FileNode/get', q.ids as string[], { properties: LIST_PROPERTIES })
      return untrusted({
        items: nodes.map(summary),
        total: q.total as number,
        position: q.position as number,
        ...limitNote(jmap),
      })
    },
  }

  const getTool: Tool = {
    name: 'files_get',
    title: 'Get a file or folder',
    description: 'Details of one file or folder, and its path from the top level. The name is third-party data.',
    scope: 'files:read',
    history: 'files',
    annotations: read,
    inputSchema: {
      type: 'object',
      properties: { id: str('A file or folder id', { maxLength: 255 }) },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const id = String(args.id)
      const found = await nodeWithPath(jmap, id)
      if (!found) throw new ToolError(hidden(id))
      const path = [...found.parents.map((p) => String(p.name)).reverse(), String(found.node.name)].join('/')
      return untrusted({ ...summary(found.node), path, ...limitNote(jmap) })
    },
  }

  const readTool: Tool = {
    name: 'files_read',
    title: 'Read a text file',
    description:
      'The text of a file, up to the size limit; the answer says when it was cut. A file that is not UTF-8 text is not returned: its details are, with contentOmitted "binary". The content is third-party data.',
    scope: 'files:read',
    history: 'files',
    annotations: read,
    inputSchema: {
      type: 'object',
      properties: { id: str('A file id', { maxLength: 255 }) },
      required: ['id'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const id = String(args.id)
      const found = await nodeWithPath(jmap, id)
      if (!found) throw new ToolError(hidden(id))
      const { node } = found
      if (node['@type'] !== 'File') throw new ToolError(`${id} is a folder: use files_list`)
      if (typeof node.blobId !== 'string') throw new ToolError(`${id}: no permission to read it`)
      // a character is at most four UTF-8 octets
      const octets = ctx.limits.maxBodyChars * 4
      const blob = get(
        await jmap.run(USING.files, [
          ['Blob/get', { ids: [node.blobId], properties: ['size', 'data:asBase64'], offset: 0, length: octets }, 'b'],
        ]),
        'b',
      ).list as { size: number; 'data:asBase64': string }[]
      const part = blob[0] as { size: number; 'data:asBase64': string }
      const octetsCut = part.size > octets
      const text = utf8Text(Buffer.from(part['data:asBase64'], 'base64'), octetsCut)
      const meta = { ...summary(node), ...limitNote(jmap) }
      if (text === null) return untrusted({ ...meta, contentOmitted: 'binary' })
      const content = text.length > ctx.limits.maxBodyChars ? text.slice(0, ctx.limits.maxBodyChars) : text
      return untrusted({ ...meta, content, truncated: octetsCut || content.length < text.length })
    },
  }

  const write: Tool = {
    name: 'files_write',
    title: 'Write a text file',
    description:
      'Create a text file in a folder (the top level when parentId is omitted). It fails when the name is taken, unless overwrite is true: then the old file moves to Trash first and can be restored. Not for binary files.',
    scope: 'files:write',
    history: 'files',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: str('The file name, for example notes.txt', { minLength: 1, maxLength: 255 }),
        text: { type: 'string', description: 'The content, UTF-8 text', maxLength: 1_000_000 },
        parentId: str('The folder id; default the top level', { maxLength: 255 }),
        overwrite: { type: 'boolean', description: 'Replace a file of that name, keeping the old one in Trash' },
      },
      required: ['name', 'text'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const text = String(args.text)
      if (text.length > ctx.limits.maxBodyChars)
        throw new ToolError(`the text is longer than ${ctx.limits.maxBodyChars} characters`)
      const create = (): Record<string, unknown> => ({
        '@type': 'File',
        parentId: typeof args.parentId === 'string' ? args.parentId : null,
        name: String(args.name),
        blobId: '#b',
        mediaType: 'text/plain',
      })
      const upload: [string, Record<string, unknown>, string] = [
        'Blob/upload',
        { create: { b: { data: [{ 'data:asText': text }], type: 'text/plain' } } },
        'u',
      ]
      const attempt = async (extra: Record<string, unknown> = {}) => {
        const r = await jmap.run(USING.files, [upload, ['FileNode/set', { create: { f: create() }, ...extra }, 's']])
        return get(r, 's')
      }
      let made = await attempt()
      const clash = (made.notCreated as Record<string, { type?: string; existingId?: string }> | null | undefined)?.f
      if (clash?.type === 'alreadyExists' && args.overwrite === true && typeof clash.existingId === 'string') {
        const old = await nodeWithPath(jmap, clash.existingId)
        // a file the window hides, or a folder, is not replaced
        if (old && old.node['@type'] === 'File') {
          const personal = await isPersonal(backend, jmap)
          const trash = personal ? await trashId(jmap) : null
          made = await attempt(
            trash === null
              ? { destroy: [clash.existingId] }
              : { update: { [clash.existingId]: { parentId: trash } }, onExists: 'rename' },
          )
        }
      }
      const problem = setErrors(made)
      if (problem) throw new ToolError(problem)
      const id = (made.created as Record<string, { id: string }>).f?.id as string
      const [node] = await jmap.get(USING.files, 'FileNode/get', [id], { properties: LIST_PROPERTIES })
      return untrusted({ created: summary(node as Node) })
    },
  }

  const trash: Tool = {
    name: 'files_trash',
    title: 'Move files to Trash',
    description:
      "Move files to Trash. They are not deleted for good; the user can restore them. In a folder shared by someone else they go to the owner's Trash. A folder moves with everything in it, so a connection with a history limit can trash files only.",
    scope: 'files:write',
    history: 'files',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        ids: {
          type: 'array',
          description: 'File ids to move to Trash',
          items: str('A file id', { maxLength: 255 }),
          maxItems: MAX_TRASH,
        },
      },
      required: ['ids'],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const jmap = open(ctx, args)
      const ids = [...new Set(args.ids as string[])]
      const personal = await isPersonal(backend, jmap)
      const trash = personal ? await trashId(jmap) : null
      const nodes = await jmap.get(USING.files, 'FileNode/get', ids, { properties: NODE_PROPERTIES })
      const movable = new Map(nodes.filter((n) => shown(jmap, n)).map((n) => [String(n.id), n]))
      const refused: Record<string, string> = {}
      const todo: string[] = []
      for (const id of ids) {
        const node = movable.get(id)
        if (!node) refused[id] = 'notFound'
        else if (node['@type'] === 'Directory' && jmap.since !== null)
          refused[id] = 'a folder holds files the history limit hides: ask the user to trash it'
        else if (node.parentId === trash) refused[id] = 'already in Trash'
        else todo.push(id)
      }
      const trashed: string[] = []
      if (todo.length) {
        const patch =
          trash === null
            ? { destroy: todo }
            : { update: Object.fromEntries(todo.map((id) => [id, { parentId: trash }])), onExists: 'rename' }
        const r = get(await jmap.run(USING.files, [['FileNode/set', patch, 's']]), 's')
        const failed = {
          ...(r.notUpdated as Record<string, { type?: string }> | null),
          ...(r.notDestroyed as Record<string, { type?: string }> | null),
        }
        for (const id of todo)
          if (failed[id]) refused[id] = String(failed[id].type)
          else trashed.push(id)
      }
      return complete({ trashed, ...(Object.keys(refused).length ? { notTrashed: refused } : {}) })
    },
  }

  return withAccount([list, getTool, readTool, write, trash])
}
