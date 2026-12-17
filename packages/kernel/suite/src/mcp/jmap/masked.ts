import { MASKED_EMAIL_CAPABILITY } from '#jmap/masked'
import { complete, type Tool, type ToolContext, ToolError } from '../tools.ts'
import { get, type Jmap, type JmapBackend, jmapFor, setErrors } from './backend.ts'

const USING = ['urn:ietf:params:jmap:core', MASKED_EMAIL_CAPABILITY]

const SHOWN = ['id', 'email', 'state', 'description', 'forDomain', 'createdAt', 'lastMessageAt']

const DESCRIPTION = { type: 'string', description: 'A short label: what the address is for', maxLength: 255 } as const

async function set(jmap: Jmap, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = get(await jmap.run(USING, [['MaskedEmail/set', args, 's']]), 's')
  const problem = setErrors(r)
  if (problem) throw new ToolError(problem)
  return r
}

/** Masked addresses through the in-process JMAP MaskedEmail methods. */
export function maskedTools(backend: JmapBackend): Tool[] {
  const open = (ctx: ToolContext) => jmapFor(backend, ctx)
  const byId = async (jmap: Jmap, id: string) => {
    const r = get(await jmap.run(USING, [['MaskedEmail/get', { ids: [id], properties: SHOWN }, 'g']]), 'g')
    const found = (r.list as Record<string, unknown>[])[0]
    if (!found) throw new ToolError(`no masked address ${id}`)
    return found
  }
  return [
    {
      name: 'masked_email_create',
      title: 'Create a masked address',
      description:
        'A new random address that delivers to your Inbox and hides your real one, e.g. for signing up to a site. Replies to mail it receives go out from it.',
      scope: 'mail:write',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          description: DESCRIPTION,
          forDomain: {
            type: 'string',
            description: 'The site it is for, as an origin (https://example.com)',
            maxLength: 255,
          },
          emailPrefix: {
            type: 'string',
            description: 'The address starts with this: a-z, 0-9 and _ only',
            maxLength: 61,
          },
        },
        additionalProperties: false,
      },
      async run(args, ctx) {
        const jmap = open(ctx)
        const r = await set(jmap, { create: { m: { state: 'enabled', ...args } } })
        const created = (r.created as Record<string, Record<string, unknown>>).m as Record<string, unknown>
        return complete(Object.fromEntries(SHOWN.map((p) => [p, created[p]])))
      },
    },
    {
      name: 'masked_email_list',
      title: 'List masked addresses',
      description: 'Your masked addresses with their labels and states (enabled, disabled, deleted, pending).',
      scope: 'mail:read',
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run(_args, ctx) {
        const r = get(await open(ctx).run(USING, [['MaskedEmail/get', { ids: null, properties: SHOWN }, 'g']]), 'g')
        const list = r.list as Record<string, unknown>[]
        return complete({ maskedEmails: list.slice(0, ctx.limits.maxResults), total: list.length })
      },
    },
    {
      name: 'masked_email_update',
      title: 'Change a masked address',
      description:
        'Change the label, or the state: enabled delivers to the Inbox, disabled sends its mail to Trash, deleted refuses its mail. A deleted address is never given out again.',
      scope: 'mail:write',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id from masked_email_list', maxLength: 255 },
          state: { type: 'string', enum: ['enabled', 'disabled', 'deleted'] },
          description: DESCRIPTION,
        },
        required: ['id'],
        additionalProperties: false,
      },
      async run(args, ctx) {
        const { id, ...patch } = args as { id: string } & Record<string, unknown>
        if (!Object.keys(patch).length) throw new ToolError('give a state or a description')
        const jmap = open(ctx)
        await set(jmap, { update: { [id]: patch } })
        return complete(await byId(jmap, id))
      },
    },
  ]
}
