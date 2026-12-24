import {
  type DirectoryBackend,
  directoryBasic,
  directoryServiceRef,
  FILES_SERVICE,
  type Principal,
  requireFilesScope,
  webAuthServiceRef,
} from '#auth'
import { filesConfigShape, filesServiceRef } from '#files'
import { ownerDomain } from '../booking/registry.ts'
import { schema } from '@haraka/config/schema'
import {
  type AccountId,
  type Cancellable,
  clockServiceRef,
  type HookKernel,
  kvServiceRef,
  type Logger,
  type ServiceRef,
} from 'haraka/core'
import { dkimKeyStoreRef } from 'haraka/outbound'
import { queueStoreRef } from 'haraka/queue'
import {
  type GroupwareParser,
  groupwareParser,
  groupwareServiceRef,
  type ImipHooks,
  type ImipService,
  imipServiceRef,
  type RecurrenceExpander,
  recurrenceExpander,
  vcardCodec,
} from '#groupware'
import { sharingServiceRef, storeConfigShape } from '#store'
import type { HttpClient, HttpMount, ServiceFactory } from 'haraka'
import { davConfigShape } from './config.ts'
import type { DirectoryEntry } from './directory-book.ts'
import { MAX_XML_BODY } from './common.ts'
import { createFilesHandler } from './files/handler.ts'
import { createDavHandler, type DavAuthenticator } from './handler.ts'
import { DAV_PREFIX, WELL_KNOWN_PATHS } from './paths.ts'
import { FILES_PREFIX } from './files/paths.ts'
import type { DavPrincipal } from './resource.ts'
import { createScheduler, itipAppliedRef, languageFromServices } from './scheduling/scheduler.ts'

/**
 * The DAV header (RFC 4918 §10.1): no locking (class 2), so Finder-style WebDAV mounts are read-only; calendar and
 * contacts clients do not lock. `calendar-proxy`, `resource-sharing` (draft-pot) and `calendarserver-sharing` tell
 * clients about delegation and sharing.
 */
export const DAV_COMPLIANCE =
  '1, 3, access-control, calendar-access, addressbook, extended-mkcol, calendar-auto-schedule, calendar-no-timezone, calendar-proxy, resource-sharing, calendarserver-sharing'

/**
 * `davService(options)` returns the `ServiceFactory` s-server lists in `config/services`. Its service mounts
 * `/dav` (`auth: 'user'`: Basic with app passwords, Bearer, or the webmail cookie through `webAuthServiceRef`) and
 * the well-known redirects, and reads `groupwareServiceRef` and `imipServiceRef` from the context's services.
 * The options are seams for tests; production takes them from the services and `dav.ini`.
 */
export interface DavServiceOptions {
  readonly parser?: GroupwareParser
  readonly expander?: RecurrenceExpander
  readonly imip?: ImipService
  readonly now?: () => number
}

export type DavServiceFactory = (options?: DavServiceOptions) => ServiceFactory

/**
 * RFC 6764 §5: `/.well-known/caldav` and `/.well-known/carddav` redirect to the context path, where the client asks
 * for DAV:current-user-principal. 301, because clients cache it.
 */
export function wellKnownMounts(target = `${DAV_PREFIX}/`): readonly HttpMount[] {
  const handle = async (_request: Request, _signal: Cancellable): Promise<Response> =>
    new Response(null, { status: 301, headers: { location: target } })
  return WELL_KNOWN_PATHS.map((prefix) => ({ prefix, auth: 'none', handle }))
}

const unauthenticated = () =>
  new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="haraka", charset="UTF-8"' } })

/** A directory principal as a DAV user; principals without a mailbox account have no DAV homes (403). */
export function davPrincipal(p: Principal): DavPrincipal | Response {
  if (p.disabled || p.account === null) return new Response(null, { status: 403 })
  return {
    id: p.id,
    account: p.account as AccountId,
    name: p.name,
    displayName: p.displayName ?? p.name,
    emails: p.emails,
    ...(p.tenant !== null ? { tenant: p.tenant } : {}),
  }
}

const fromPrincipal = (p: Principal | null) => {
  if (p === null) return { ok: false as const, response: unauthenticated() }
  const principal = davPrincipal(p)
  return principal instanceof Response ? { ok: false as const, response: principal } : { ok: true as const, principal }
}

/**
 * HTTP Basic for servers without s-auth's web verifier, through `directoryBasic` (the same login rules as every
 * protocol). `allowInsecure` (`dav.ini allow_insecure`) counts a plain-HTTP request as secure.
 */
export function directoryDavAuthenticator(
  directory: DirectoryBackend,
  allowInsecure: () => boolean,
  log: Logger,
  service?: string,
): DavAuthenticator {
  const basic = directoryBasic(directory, log, service)
  return async (request, client, signal) => {
    const peer = client && { ip: client.ip, secure: client.secure || allowInsecure() }
    return fromPrincipal(await basic(request.headers.get('authorization'), peer, signal))
  }
}

/**
 * The DAV service: `/dav` and the RFC 6764 well-known redirects on the shared HTTP listener, over the groupware store
 * (`groupwareServiceRef`). Requests authenticate through s-auth's web verifier (Basic with app passwords, Bearer, the
 * webmail cookie), or the directory's passwords without it.
 */
export const davService: DavServiceFactory =
  (options = {}) =>
  async (ctx) => {
    const config = await ctx.config.load('dav.ini', schema(davConfigShape))
    const current = () => config.current().value
    const authenticator =
      (forFiles: boolean): DavAuthenticator =>
      async (request, client, signal) => {
        const web = ctx.services.find(webAuthServiceRef)
        if (web) {
          const secure = client?.secure !== false || current().main.allow_insecure
          const info = { ...(client && { ip: client.ip }), secure }
          const verified = forFiles
            ? await requireFilesScope(web, request, info, signal)
            : await web.verifyRequest(request, info, signal, { appPasswords: true })
          if (!verified.ok) return verified
          // native clients never send the webmail cookie; refusing it here removes cross-site requests to file bytes
          if (forFiles && verified.via === 'cookie') return { ok: false, response: new Response(null, { status: 403 }) }
          return fromPrincipal(verified.principal)
        }
        const directory = ctx.services.find(directoryServiceRef)
        if (directory)
          return directoryDavAuthenticator(
            directory,
            () => current().main.allow_insecure,
            ctx.log,
            forFiles ? FILES_SERVICE : undefined,
          )(request, client, signal)
        return fromPrincipal(null)
      }
    const authenticate = authenticator(false)
    /** The files mount: no cookies, and not for a user whose domain switched files off. */
    const authenticateFiles: DavAuthenticator = async (request, client, signal) => {
      const auth = await authenticator(true)(request, client, signal)
      if (!auth.ok) return auth
      const domain = await ctx.services
        .find(directoryServiceRef)
        ?.domain(ownerDomain({ emails: auth.principal.emails, username: auth.principal.name }), signal)
      return domain?.files === false ? { ok: false, response: new Response(null, { status: 403 }) } : auth
    }
    // the directory book switch is the sharing config's; unknown store.ini keys are ignored here
    const store = await ctx.config.load('store.ini', schema({ sharing: storeConfigShape.sharing }))
    const parser = options.parser ?? groupwareParser
    const clock = ctx.services.find(clockServiceRef)
    const now = options.now ?? (clock ? () => clock.now() : Date.now)
    const scheduler = createScheduler({
      groupware: () => ctx.services.get(groupwareServiceRef),
      directory: () => ctx.services.find(directoryServiceRef),
      queue: () => ctx.services.find(queueStoreRef),
      dkimKeys: () => ctx.services.find(dkimKeyStoreRef),
      kv: () => ctx.services.find(kvServiceRef),
      language: languageFromServices(ctx.services),
      parser,
      config: current,
      log: ctx.log.child({ origin: 'imip' }),
      me: ctx.me,
      // HarakaHooks extends ImipHooks: the composed kernel serves the imip_* hooks
      kernel: ctx.kernel as unknown as HookKernel<ImipHooks>,
      onApplied: async (applied, signal) => ctx.services.find(itipAppliedRef)?.(applied, signal),
      now,
    })
    const handler = createDavHandler({
      sharing: () => ctx.services.get(sharingServiceRef),
      authenticate,
      directory: {
        enabled: () => store.current().value.sharing.directory_book,
        async list(tenant, signal) {
          const admin = ctx.services.find(directoryServiceRef)?.admin
          const out: DirectoryEntry[] = []
          for (let after: string | null | undefined; admin && after !== null; ) {
            const page = await admin.listPrincipals({ tenant, limit: 500, ...(after && { after }) }, signal)
            out.push(...page.items.filter((p) => !p.disabled))
            after = page.next
          }
          return out
        },
      },
      async principalSearch(tenant, text, limit, signal) {
        const admin = ctx.services.find(directoryServiceRef)?.admin
        const page = await admin?.listPrincipals({ tenant, search: text, limit }, signal)
        return (page?.items ?? []).flatMap((p) => {
          const found = p.kind === 'individual' || p.kind === 'shared' ? davPrincipal(p) : null
          return found === null || found instanceof Response ? [] : [found]
        })
      },
      directoryPrincipal: async (id, signal) =>
        (await ctx.services.find(directoryServiceRef)?.principal(id, signal)) ?? null,
      principalOf: async (account, signal) => {
        const found = await ctx.services.find(directoryServiceRef)?.principalByAccount?.(account, signal)
        const principal = found ? davPrincipal(found) : null
        return principal instanceof Response ? null : principal
      },
      config: current,
      log: ctx.log.child({ origin: 'dav' }),
      // groupwareParser expands recurrences with recurrenceExpander by default
      parser,
      scheduler,
      vcard: vcardCodec,
      expander: options.expander ?? recurrenceExpander,
      now,
    })
    const filesConfig = await ctx.config.load('files.ini', schema(filesConfigShape))
    const files = createFilesHandler({
      sharing: () => ctx.services.get(sharingServiceRef),
      authenticate: authenticateFiles,
      config: current,
      log: ctx.log.child({ origin: 'dav' }),
      now,
      directoryPrincipal: async (id, signal) =>
        (await ctx.services.find(directoryServiceRef)?.principal(id, signal)) ?? null,
    })
    const filesMount: HttpMount = {
      prefix: FILES_PREFIX,
      auth: 'user',
      get maxBodyBytes() {
        return filesConfig.current().value.limits.max_file_size
      },
      handle: async (request: Request, signal: Cancellable, client?: HttpClient) =>
        ctx.services.find(filesServiceRef) && current().files.enabled
          ? files(request, signal, client)
          : new Response(null, { status: 404 }),
    }
    const dav: HttpMount = {
      prefix: DAV_PREFIX,
      auth: 'user',
      get maxBodyBytes() {
        return Math.max(current().limits.max_resource_size, MAX_XML_BODY)
      },
      handle: (request: Request, signal: Cancellable, client?: HttpClient) => handler(request, signal, client),
    }
    return {
      name: 'dav',
      http: [filesMount, dav, ...wellKnownMounts()],
      provides: [{ ref: imipServiceRef as ServiceRef<unknown>, impl: options.imip ?? scheduler }],
      health: () => [
        {
          name: 'dav',
          ok: ctx.services.find(sharingServiceRef) !== undefined,
          detail: ctx.services.find(sharingServiceRef) ? 'groupware store' : 'no groupware store',
        },
      ],
    }
  }

/** The `config/services` entry `haraka-suite/dav`. */
export const service: ServiceFactory = davService()
