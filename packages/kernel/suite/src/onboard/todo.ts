import type { Cancellable, PrincipalId } from 'haraka/core'
import { createServiceRef } from 'haraka/core'
import type { HttpMount } from 'haraka'
import { type DirectoryBackend, json, problem } from '#auth'
import type { VideoPage } from '../booking/video-pages.ts'
import { type StoreMaintenance, needsAttention } from '../store-maintenance.ts'
import type { AcmeManagerLike } from './certificates.ts'
import { type DoctorReport, failing } from './doctor.ts'
import { failedOrders } from './host-certificates.ts'
import type { OnboardRoutesOptions } from './routes.ts'

/** A list with posts held for moderation. */
export interface HeldList {
  readonly list: string
  readonly address: string
  readonly held: number
}

/** The `lists` service's held posts; the service provides it, so the count needs no knowledge of lists. */
export interface HeldPosts {
  /** Every list that holds posts, by address. */
  heldLists(signal?: Cancellable): Promise<readonly HeldList[]>
}
export const heldPostsRef = createServiceRef<HeldPosts>('lists.heldPosts')

/** The pages that ask for video calls while no provider is loaded; the JMAP service's engine answers. */
export interface VideoPagesSource {
  videoPages(signal?: Cancellable): Promise<readonly VideoPage[]>
}

/**
 * `GET /api/v1/todo`: what waits for an admin, one count per place that deals with it. The admin UI shows each on
 * its section of the navigation and the webmail their sum on its link to the admin panel.
 */
export interface TodoCounts {
  /** Posts held for moderation on every list; the lists API is the operator's, so a tenant admin counts none. */
  readonly lists: number
  /** `lists` by list: each list that holds posts. */
  readonly heldLists: readonly HeldList[]
  /** Domains whose latest DNS check fails a required record or the reverse DNS, of those the caller may see. */
  readonly dns: number
  /** ACME orders that failed and that no later order replaced. */
  readonly certificates: number
  /** The server's sending addresses listed on a DNS blocklist, counted per (address, list), except muted ones. */
  readonly blocklists: number
  /** 1 when the blob GC, the files sweep or the scheduled backup failed its last run or has not succeeded in three intervals (the backup: `alert_after`); operators only. */
  readonly storage: number
  /** 1 while the caller signs in with the password quickstart generated for it. */
  readonly password: number
  /** Booking pages that ask for video calls while no video provider is loaded; operators only. */
  readonly video: number
  /** `video` by page: each page's address and whose it is. */
  readonly videoPages: readonly VideoPage[]
  readonly total: number
}

export interface TodoOptions {
  readonly reports: () => readonly DoctorReport[]
  readonly verify: OnboardRoutesOptions['verify']
  readonly directory?: Pick<DirectoryBackend, 'domain' | 'admin'>
  readonly acme?: Pick<AcmeManagerLike, 'orders'>
  /** The lists service's held posts; without the service nothing is held. */
  readonly held?: () => HeldPosts | undefined
  /** Listed, unmuted (address, list) pairs of the server's own sending addresses. */
  readonly blocklists?: () => Promise<number>
  /** Whether `principal` still has quickstart's generated password (`hasGeneratedPassword`). */
  readonly generatedPassword?: (principal: PrincipalId, signal: Cancellable) => Promise<boolean>
  /** The booking pages that ask for video calls; without the JMAP service there are none. */
  readonly video?: () => VideoPagesSource | undefined
  /** The store's scheduled jobs; without the store service there are none. */
  readonly maintenance?: () => Pick<StoreMaintenance, 'status'> | undefined
  readonly now?: () => number
}

/**
 * The latest reports of the domains the caller may see, each with its domain's tenant; one deleted since its last
 * check is left out. Operators see every domain, tenant admins their own tenant's.
 */
export async function visibleReports(
  reports: readonly DoctorReport[],
  directory: Pick<DirectoryBackend, 'domain' | 'admin'> | undefined,
  caller: { readonly operator: boolean; readonly tenant: string | null },
  signal: Cancellable,
): Promise<{ readonly report: DoctorReport; readonly tenant: string | null }[]> {
  // one listing instead of a lookup per report, where the directory can list
  const listed = directory?.admin
    ? new Map((await directory.admin.listDomains({}, signal)).map((d) => [d.name as string, d]))
    : null
  const out: { report: DoctorReport; tenant: string | null }[] = []
  for (const report of reports) {
    const info = (listed ? listed.get(report.domain) : await directory?.domain(report.domain, signal)) ?? null
    // a domain deleted since its last check
    if (directory && info === null) continue
    const tenant = info?.tenant ?? null
    if (!caller.operator && tenant !== caller.tenant) continue
    out.push({ report, tenant })
  }
  return out
}

/**
 * The to-do counts of the admin API, mounted by the onboard service: it already verifies operators and tenant admins
 * through s-auth and holds most of the counts (the DNS checks, the certificate orders, the blocklists). Tenant admins get
 * their own tenant's DNS problems only; a plain user gets 403.
 */
export function todoMount(opts: TodoOptions): HttpMount {
  return {
    prefix: '/api/v1/todo',
    auth: 'none',
    async handle(request, signal, client) {
      if (new URL(request.url).pathname.replace(/^\/api\/v1\/todo\/?/, '') !== '') return problem(404, 'not-found')
      if (request.method !== 'GET') return problem(405, 'method-not-allowed')
      const verified = await opts.verify(request, signal, client)
      if (!verified.ok) return verified.response
      const roles = verified.principal.roles ?? []
      const caller = {
        operator: roles.includes('operator'),
        tenant: roles.includes('tenant-admin') ? verified.principal.tenant : null,
      }
      if (!caller.operator && caller.tenant === null) return problem(403, 'forbidden')
      // the lists API, the certificates, the server's addresses and the booking pages are the operator's: a tenant
      // admin counts DNS problems only
      const held = caller.operator ? opts.held?.() : undefined
      const videoSource = caller.operator ? opts.video?.() : undefined
      const maintenance = caller.operator ? opts.maintenance?.() : undefined
      const [heldLists, seen, certificates, blocklists, generated, videoPages, jobs] = await Promise.all([
        held ? held.heldLists(signal) : [],
        visibleReports(opts.reports(), opts.directory, caller, signal),
        caller.operator && opts.acme ? failedOrders(opts.acme).length : 0,
        caller.operator && opts.blocklists ? opts.blocklists() : 0,
        opts.generatedPassword?.(verified.principal.id, signal) ?? false,
        videoSource ? videoSource.videoPages(signal) : [],
        maintenance?.status(signal),
      ])
      const lists = heldLists.reduce((n, l) => n + l.held, 0)
      const dns = seen.filter(({ report }) => report.checks.some(failing)).length
      const password = generated ? 1 : 0
      const video = videoPages.length
      const storage = jobs && needsAttention(jobs, (opts.now ?? Date.now)()) ? 1 : 0
      return json({
        lists,
        heldLists,
        dns,
        certificates,
        blocklists,
        storage,
        password,
        video,
        videoPages,
        total: lists + dns + certificates + blocklists + storage + password + video,
      })
    },
  }
}
