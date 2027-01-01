import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { credentialEventsRef, directoryPrincipals, directoryServiceRef, type Principal } from '#auth'
import {
  type AccountId,
  type Cancellable,
  clockServiceRef,
  createServiceRef,
  kvServiceRef,
  metricsServiceRef,
  type PrincipalId,
  type ServiceRef,
  videoProviderRef,
} from 'haraka/core'
import { type ItipApplied, itipAppliedRef, planChange, type Scheduler, sendPlan, withRecordedStatuses } from '#dav'
import { schema } from '@haraka/config/schema'
import type { HarakaService, HttpMount, ServiceFactory } from 'haraka'
import { firstProcess } from 'haraka/extension'
import { submissionFilterRef } from 'haraka/core/submission'
import { dkimKeyStoreRef } from 'haraka/outbound'
import { queueStoreRef } from 'haraka/queue'
import { sieveScriptStoreRef } from '#sieve'
import { filesConfigShape, filesServiceRef } from '#files'
import { sharingServiceRef, storeConfigShape, storeServiceRef } from '#store'
import {
  groupwareParser,
  groupwareServiceRef,
  imipServiceRef,
  type ParsedCalendar,
  type RecurrenceExpander,
  recurrenceExpander,
} from '#groupware'
import { anyOf, type Authenticator, directoryAuthenticator, principalFromDirectory } from './auth.ts'
import { type WebAuthLike, webAuthRef } from './web-auth-ref.ts'
import type { SchedulingSender } from './calendars/gw.ts'
import { jmapConfigShape } from './config.ts'
import type { JmapPrincipal } from './protocol.ts'
import { directoryRoute, type SubmissionRoute } from './mail/submission.ts'
import { fromBase64url } from './push/base64url.ts'
import { generateVapidKeys, persistentVapidKeys } from './push/vapid.ts'
import { createJmapServer, type JmapServer, PATHS } from './server.ts'
import { imageProxyRef } from '../webmail/image-proxy.ts'
import { trustedAuthserv } from '../auth-results.ts'
import { BookingEngine, bookingEngineRef } from '../booking/engine.ts'
import { EventMeetings, eventMeetingsRef } from '../booking/meetings.ts'
import { readPage } from '../booking/pages.ts'
import { ownerDomain, SlugRegistry } from '../booking/registry.ts'
import { VideoPages } from '../booking/video-pages.ts'
import { persistentImageKey } from '../webmail/image-proxy.ts'
import { queueSystemMail } from '../system-mail.ts'
import { accountLanguagesRef, languageOfRef, type PersonRef } from '../i18n-server.ts'
import { accountLanguages } from './language.ts'

/** RFC 8292 `sub`: jmap.ini's, else this server's postmaster (Apple's push service refuses a localhost contact). */
export const vapidSubject = (configured: string, me: string): string => configured || `mailto:postmaster@${me}`

/** A JMAP user as the scheduler names it. */
const davPrincipal = (p: JmapPrincipal) => ({
  id: p.principalId ?? (p.username as never),
  account: p.accountId,
  name: p.username,
  displayName: p.name,
  emails: p.emails,
})

const personOf = (p: JmapPrincipal): PersonRef => ({
  id: (p.principalId ?? p.username) as PrincipalId,
  account: p.accountId,
  emails: p.emails,
  name: p.username,
})

/** How often the first process looks for snoozed mail that no running process is waiting for. */
const SNOOZE_RESCAN_MS = 600_000

const stampOf = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')

/** `sendSchedulingMessages` through the DAV scheduling service, which records how each invitation went. */
export function schedulingSender(scheduler: () => Scheduler | undefined, now: () => number): SchedulingSender {
  return async (principal, before, after, signal, sentBy) => {
    const s = scheduler()
    if (!s?.message) return null
    const plan = planChange(
      before,
      after,
      principal.emails.map((e) => `mailto:${e}`),
      stampOf(now()),
    )
    const at = now()
    const statuses = await sendPlan(
      plan,
      {
        scheduler: s,
        parser: groupwareParser,
        principal: davPrincipal(principal),
        sentBy: sentBy ? davPrincipal(sentBy) : null,
        origin: { via: 'jmap', session: null, principal: (sentBy ?? principal).principalId ?? null },
        window: { start: at - 2 * 365 * 86_400_000, end: at + 2 * 365 * 86_400_000 },
        ...(signal && { signal }),
      },
      after ?? before,
    )
    if (plan.role !== 'organizer' || after === null) return null
    const recorded = withRecordedStatuses(before, after, statuses)
    return isDeepStrictEqual(recorded, after) ? null : recorded
  }
}

/** The JMAP server for in-process callers (`JmapServer.call`): the MCP tools run their method calls through it. */
export const jmapServerRef = createServiceRef<JmapServer>('jmap.server')

/** MaskedEmail `createdBy` for a web request: a cookie is the webmail's session. */
export const clientName = (via: string | undefined, credential: string | undefined): string =>
  via === 'cookie' ? 'Webmail' : credential === 'app-password' ? 'App password' : 'API'

export function webAuthenticator(web: WebAuthLike): Authenticator {
  return async (request, signal, client, service) => {
    // JMAP is a data service: app passwords (scoped `http`, or `files` for the file transfer routes) are its clients' credentials
    const r = await web.verifyRequest(request, client, signal, { appPasswords: true, ...(service && { service }) })
    if (!r.ok) return null
    const p = principalFromDirectory(r.principal)
    return p && { ...p, client: clientName(r.via, r.identity?.credential) }
  }
}

export interface JmapServiceOptions {
  /** Extra authenticators tried before the directory (s-auth's request verifier, test tokens). */
  readonly authenticators?: readonly Authenticator[]
  readonly route?: SubmissionRoute
  /** Recurrence expansion for JMAP Calendars; default the `recurrenceExpander`. */
  readonly expander?: RecurrenceExpander
}

/**
 * The JMAP service: HTTP mounts for the session, API, upload, download and EventSource on the shared
 * listener. RFC 8887 WebSocket needs the listener's `upgrade` event; the server is returned as `jmap` for that.
 */
export function jmapServiceFactory(options: JmapServiceOptions = {}): ServiceFactory {
  return async (ctx) => {
    const jmapIni = await ctx.config.load('jmap.ini', schema(jmapConfigShape))
    const cfg = jmapIni.current().value
    const log = ctx.log.child({ origin: 'jmap' })
    const directory = ctx.services.find(directoryServiceRef)
    const web = ctx.services.find(webAuthRef)
    const authenticators = anyOf(
      ...(options.authenticators ?? []),
      ...(web ? [webAuthenticator(web)] : directory ? [directoryAuthenticator(directory, log)] : []),
    )
    // as dav.ini: plain-http credentials count as secure while allow_insecure is set (development only)
    const authenticate: Authenticator = (request, signal, client, service) =>
      authenticators(
        request,
        signal,
        client && jmapIni.current().value.main.allow_insecure ? { ...client, secure: true } : client,
        service,
      )
    const sharing = ctx.services.find(sharingServiceRef)
    const filesIni = await ctx.config.load('files.ini', schema(filesConfigShape))
    const filesOn = cfg.files.enabled && sharing !== undefined && ctx.services.find(filesServiceRef) !== undefined
    // store.ini [sharing]: the Everyone principal's mayShareWith and the directory book
    const store = await ctx.config.load('store.ini', schema({ sharing: storeConfigShape.sharing }))
    const clock = ctx.services.find(clockServiceRef)
    const now = clock ? () => clock.now() : Date.now
    const storeService = ctx.services.get(storeServiceRef)
    const kv = () => ctx.services.find(kvServiceRef)
    const registry = new SlugRegistry(kv, async (ref, slug, signal) => {
      const page = await readPage(storeService, ref.account as never, ref.page, signal)
      return page?.slug === slug
    })
    /** The user's primary address's domain: its switches for booking pages and video calls default to on. */
    const domainOf = (p: JmapPrincipal, signal?: Cancellable) =>
      ctx.services.find(directoryServiceRef)?.domain(ownerDomain(p), signal)
    const allowed = async (p: JmapPrincipal, signal?: Cancellable) =>
      (await domainOf(p, signal))?.bookingPages !== false
    const videoPages = new VideoPages(kv)
    const video = () => ctx.services.find(videoProviderRef)
    const linkKey = ctx.root ? persistentImageKey(path.join(ctx.root, 'data', 'booking.key')) : randomBytes(32)
    const groupwareService = ctx.services.find(groupwareServiceRef)
    /** The language of an account's owner; the resolver may be composed after JMAP, so it is looked up per call. */
    const ownerLanguage = async (account: AccountId, signal?: Cancellable) =>
      (await ctx.services.find(languageOfRef)?.forAccount(account, signal)) ?? 'en'
    const meetings =
      cfg.booking.enabled && groupwareService && cfg.calendars.enabled
        ? new EventMeetings({
            groupware: groupwareService,
            key: linkKey,
            video,
            allowed: async (p, signal) => (await domainOf(p, signal))?.videoCalls !== false,
            owner: async (account, signal) =>
              ctx.services.find(directoryServiceRef)?.principalByAccount?.(account, signal),
            language: ownerLanguage,
            now,
            log,
          })
        : undefined
    const booking = cfg.booking.enabled
      ? {
          registry,
          allowed,
          videoPages,
          video,
          ...(meetings ? { meetings } : {}),
          ...(cfg.booking.public_url ? { publicUrl: cfg.booking.public_url } : {}),
        }
      : undefined
    const server = createJmapServer({
      now,
      kv,
      store: storeService,
      ...(filesOn
        ? {
            files: {
              maxFileSize: filesIni.current().value.limits.max_file_size,
              maxPendingUpload: cfg.files.max_pending_upload,
              // the domain may switch files off for its accounts (absent: on)
              allowed: async (owner: JmapPrincipal, signal?: Cancellable) =>
                (await domainOf(owner, signal))?.files !== false,
            },
          }
        : {}),
      ...(booking ? { booking } : {}),
      ...(sharing
        ? {
            sharing,
            // the directory may be composed after JMAP: looked up on every call
            principals: directoryPrincipals(() => ctx.services.find(directoryServiceRef)),
            shareWithAnyone: store.current().value.sharing.users_may_share_with_anyone,
            directoryBook: {
              enabled: () => store.current().value.sharing.directory_book,
              async list(tenant, signal) {
                const admin = ctx.services.find(directoryServiceRef)?.admin
                const out: Principal[] = []
                for (let after: string | null | undefined; admin && after !== null; ) {
                  const page = await admin.listPrincipals({ tenant, limit: 500, ...(after && { after }) }, signal)
                  out.push(...page.items.filter((p) => !p.disabled))
                  after = page.next
                }
                return out
              },
            },
          }
        : {}),
      authenticate,
      log,
      // auth may be composed after JMAP: looked up when a channel opens
      credentialEvents: { subscribe: (l) => ctx.services.find(credentialEventsRef)?.subscribe(l) ?? (() => {}) },
      queue: () => ctx.services.find(queueStoreRef),
      filter: () => ctx.services.find(submissionFilterRef),
      dkimKeys: () => ctx.services.find(dkimKeyStoreRef),
      ...(ctx.services.find(sieveScriptStoreRef) ? { sieveScripts: ctx.services.get(sieveScriptStoreRef) } : {}),
      ...(ctx.services.find(groupwareServiceRef) ? { groupware: ctx.services.get(groupwareServiceRef) } : {}),
      // the scheduling service (`haraka-suite/dav`) may be composed after JMAP, so it is looked up per change
      schedule: schedulingSender(() => ctx.services.find(imipServiceRef) as Scheduler | undefined, now),
      calendars: cfg.calendars.enabled,
      expander: options.expander ?? recurrenceExpander,
      // The directory may be provided by a service listed after this one, so it is looked up per recipient.
      route:
        options.route ??
        directoryRoute(async (domain, signal) => {
          const dir = ctx.services.find(directoryServiceRef)
          return dir === undefined ? null : dir.domain(domain, signal)
        }),
      imageProxy: () => ctx.services.find(imageProxyRef),
      // the resolver may be composed after JMAP; without it the session names no default
      defaultLanguage: async (p, signal) =>
        (await ctx.services.find(languageOfRef)?.defaultForPerson(personOf(p), signal)) ?? '',
      alertLanguage: async (p, signal) =>
        (await ctx.services.find(languageOfRef)?.forPerson(personOf(p), signal)) ?? 'en',
      masked: () => ctx.services.find(directoryServiceRef)?.masked,
      authserv: await trustedAuthserv(ctx),
      ...(cfg.main.public_url ? { publicUrl: cfg.main.public_url } : {}),
      ...(ctx.ownHost ? { ownHost: ctx.ownHost } : {}),
      hostname: cfg.main.hostname,
      maxPingSeconds: cfg.push.max_ping,
      // RFC 9749: without a configured pair, the install's saved one (library mode: a new one per start)
      vapid: {
        ...(cfg.push.vapid_public_key && cfg.push.vapid_private_key
          ? {
              publicKey: fromBase64url(cfg.push.vapid_public_key),
              privateKey: fromBase64url(cfg.push.vapid_private_key),
            }
          : ctx.root === null
            ? generateVapidKeys()
            : persistentVapidKeys(path.join(ctx.root, 'data', 'vapid.json'))),
        subject: vapidSubject(cfg.push.vapid_subject, ctx.me),
      },
      allowHttpPush: cfg.push.allow_http_push,
      pushAllow: cfg.push.allow,
      accountIdleMs: cfg.limits.account_idle,
      limits: {
        maxSizeUpload: cfg.limits.max_size_upload,
        maxSizeBlob: cfg.limits.max_size_upload,
        maxConcurrentUpload: cfg.limits.max_concurrent_upload,
        maxSizeRequest: cfg.limits.max_size_request,
        maxConcurrentRequests: cfg.limits.max_concurrent_requests,
        maxCallsInRequest: cfg.limits.max_calls_in_request,
        maxObjectsInGet: cfg.limits.max_objects_in_get,
        maxObjectsInSet: cfg.limits.max_objects_in_set,
      },
    })
    const mount = (prefix: string, auth: HttpMount['auth'], maxBodyBytes?: number): HttpMount => ({
      prefix,
      auth,
      ...(maxBodyBytes !== undefined && { maxBodyBytes }),
      handle: (request, signal, client) => server.handle(request, signal, client),
    })
    ctx.signal?.addEventListener(
      'abort',
      () => server.close().catch((err) => log.warn('closing JMAP failed', err as Error)),
      { once: true },
    )
    // an iTIP message applied to an account's calendar becomes a CalendarEventNotification (draft-35 §7)
    const itipApplied = async (applied: ItipApplied) => {
      const owner = await ctx.services.find(directoryServiceRef)?.principalByAccount?.(applied.account)
      const principal = owner ? principalFromDirectory(owner) : null
      if (!principal) return
      const from = applied.message.from
      await server.calendarNotification(principal, {
        changedBy: {
          name: from.replace(/^mailto:/, ''),
          email: from.startsWith('mailto:') ? from.slice(7) : null,
          principalId: null,
          calendarAddress: from,
        },
        comment: applied.message.comment,
        type: applied.type,
        calendarEventId: applied.object.id,
        event: ((applied.object.parsed as ParsedCalendar | undefined)?.events[0] ?? {}) as Record<string, unknown>,
      })
    }
    const languages = accountLanguages(server, async (account, signal) => {
      const owner = await ctx.services.find(directoryServiceRef)?.principalByAccount?.(account, signal)
      return owner ? principalFromDirectory(owner) : null
    })
    const keys = () => ctx.services.find(dkimKeyStoreRef)
    const engine =
      booking && groupwareService && cfg.calendars.enabled
        ? new BookingEngine({
            store: storeService,
            groupware: groupwareService,
            expander: options.expander ?? recurrenceExpander,
            registry,
            kv,
            async owner(account, signal) {
              const found = await ctx.services.find(directoryServiceRef)?.principalByAccount?.(account, signal)
              const p = found ? principalFromDirectory(found) : null
              return p && (await allowed(p, signal)) ? p : null
            },
            call: (principal, request, signal) => server.call(principal, request, signal),
            notification: (principal, n) => server.calendarNotification(principal, n),
            ownerLanguage,
            mail: async (to, message, signal) => {
              const k = keys()
              await queueSystemMail(
                { me: ctx.me, services: ctx.services, ...(k ? { keys: k } : {}) },
                [to],
                message,
                signal,
              )
            },
            key: linkKey,
            hostname: ctx.me,
            video,
            videoPages,
            ...(ctx.services.find(metricsServiceRef) && { metrics: ctx.services.get(metricsServiceRef) }),
            ...((cfg.booking.public_url || cfg.main.public_url) && {
              publicUrl: (cfg.booking.public_url || cfg.main.public_url).replace(/\/$/, ''),
            }),
            limits: {
              perIp: cfg.booking.per_ip,
              perPage: cfg.booking.per_page,
              windowMs: cfg.booking.window,
              openPerEmail: cfg.booking.open_per_email,
            },
            now,
            log,
          })
        : undefined
    /** Every user in the directory, a page at a time. */
    const eachUser = async (each: (users: JmapPrincipal[]) => Promise<void>) => {
      const admin = ctx.services.find(directoryServiceRef)?.admin
      for (let after: string | null | undefined; admin && after !== null && !ctx.signal?.aborted; ) {
        const page = await admin.listPrincipals({ limit: 500, ...(after && { after }) }, ctx.signal)
        await each(page.items.flatMap((p) => principalFromDirectory(p) ?? []))
        after = page.next
      }
    }
    /**
     * After a restart, a user's push channels run again without the webmail opened first, and mail snoozed until a
     * time that passed while the server was down wakes. Every process wakes what it snoozed itself; this scan, run
     * again on a timer with `push` off, also covers what a process that has since stopped left behind.
     */
    const resume = (push: boolean) =>
      eachUser(async (users) => {
        if (push) await server.resumePush(users).catch((err) => log.warn('resuming web push failed', err as Error))
        await server.resumeSnooze(users).catch((err) => log.warn('waking snoozed mail failed', err as Error))
      }).catch((err) => log.warn('listing users to resume failed', err as Error))
    let rescan: NodeJS.Timeout | undefined
    const service: HarakaService & { readonly jmap: typeof server } = {
      name: 'jmap',
      async start() {
        // one process scans for the install; another node that also watches a user sends nothing the kv has claimed
        if (firstProcess()) {
          void resume(true)
          rescan = setInterval(() => void resume(false), SNOOZE_RESCAN_MS)
          rescan.unref()
        }
      },
      http: [
        mount(PATHS.wellKnown, 'user'),
        mount(PATHS.session, 'user'),
        mount(PATHS.api, 'user', cfg.limits.max_size_request),
        mount(
          PATHS.upload,
          'user',
          filesOn
            ? Math.max(cfg.limits.max_size_upload, filesIni.current().value.limits.max_file_size)
            : cfg.limits.max_size_upload,
        ),
        mount(PATHS.download, 'user'),
        ...(filesOn ? [mount(PATHS.filesWrite, 'user', filesIni.current().value.limits.max_file_size)] : []),
        mount(PATHS.eventSource, 'user'),
        {
          ...mount(PATHS.ws, 'user'),
          // RFC 8887: the shared listener hands this prefix's HTTP upgrades over raw
          upgrade: (request, socket, head, client) => {
            server.upgrade(request, socket, head, client).catch(() => socket.destroy())
          },
        },
      ],
      provides: [
        { ref: jmapServerRef, impl: server },
        { ref: itipAppliedRef as ServiceRef<unknown>, impl: itipApplied },
        { ref: accountLanguagesRef as ServiceRef<unknown>, impl: languages },
        ...(engine ? [{ ref: bookingEngineRef as ServiceRef<unknown>, impl: engine }] : []),
        ...(meetings ? [{ ref: eventMeetingsRef as ServiceRef<unknown>, impl: meetings }] : []),
      ],
      async drain() {
        clearInterval(rescan)
        await server.close()
      },
      health: () => [{ name: 'jmap', ok: true, detail: JSON.stringify(server.stats()) }],
      jmap: server,
    }
    return service
  }
}

export const jmapService: ServiceFactory = jmapServiceFactory()
