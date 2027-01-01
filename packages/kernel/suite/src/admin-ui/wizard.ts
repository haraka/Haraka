import type { DirectoryApi, Domain } from './directory.ts'
import { adminDns } from './dns.i18n.ts'
import { describeError } from './format.ts'
import type { DkimAlgorithm, DkimKey, DnsRecord, DoctorReport, OnboardApi } from './onboard.ts'
import { sortKeys } from './onboard.ts'
import { Store } from './store.ts'
import { domainName } from './validate.ts'

/** The onboarding steps in order: create the domain, a DKIM key, publish the records, check DNS, done. */
export const STEPS = ['domain', 'dkim', 'records', 'doctor', 'done'] as const
export type Step = (typeof STEPS)[number]

export interface WizardState {
  readonly step: Step
  readonly domain: string | null
  readonly keys: readonly DkimKey[]
  readonly records: readonly DnsRecord[]
  readonly report: DoctorReport | null
  readonly busy: boolean
  readonly error: string | null
}

export interface DomainInput {
  readonly name: string
  readonly tenant?: string | null
  readonly kind?: Domain['kind']
  /** The domain an `alias` domain delivers to. */
  readonly aliasOf?: string
}

/**
 * The per-domain onboarding wizard (docs/reference/onboard-api.md). Every step calls the real API and keeps the answer; the UI
 * only renders `store` and calls the actions. Opening the wizard on an existing domain resumes at the DKIM step.
 */
export class OnboardingWizard {
  readonly store: Store<WizardState>
  readonly #dir: DirectoryApi
  readonly #onboard: OnboardApi

  constructor(dir: DirectoryApi, onboard: OnboardApi) {
    this.#dir = dir
    this.#onboard = onboard
    this.store = new Store<WizardState>({
      step: 'domain',
      domain: null,
      keys: [],
      records: [],
      report: null,
      busy: false,
      error: null,
    })
  }

  get state(): WizardState {
    return this.store.get()
  }

  async #run(work: () => Promise<Partial<WizardState>>): Promise<boolean> {
    this.store.set({ busy: true, error: null })
    try {
      this.store.set({ ...(await work()), busy: false })
      return true
    } catch (err) {
      this.store.set({ busy: false, error: describeError(err) })
      return false
    }
  }

  /** Creates the domain (an existing one is kept as it is) and moves to the DKIM step. */
  create(input: DomainInput): Promise<boolean> {
    const name = domainName(input.name)
    if (name === null) {
      const typed = input.name.trim()
      this.store.set({
        error: typed ? adminDns.t('wizard.invalidName', { name: typed }) : adminDns.t('wizard.emptyName'),
      })
      return Promise.resolve(false)
    }
    return this.#run(async () => {
      const existing = (await this.#dir.domains()).find((d) => d.name === name)
      if (existing === undefined)
        await this.#dir.putDomain({ name, tenant: input.tenant ?? null, kind: input.kind ?? 'local' })
      return { domain: name, step: 'dkim', keys: sortKeys(await this.#onboard.dkim(name)) }
    })
  }

  /**
   * Creates a domain without the DKIM and DNS steps: a relay or alias has no keys or records to set up, and a local
   * domain of a server without the onboard service has nowhere to set them up. One that exists is an error.
   */
  createRouted(input: DomainInput & { readonly kind: Domain['kind'] }): Promise<string | null> {
    const name = domainName(input.name)
    const aliasOf = input.kind === 'alias' ? domainName(input.aliasOf ?? '') : undefined
    const bad = name === null ? input.name : aliasOf === null ? (input.aliasOf ?? '') : null
    if (bad !== null) {
      const typed = bad.trim()
      this.store.set({
        error: typed ? adminDns.t('wizard.invalidName', { name: typed }) : adminDns.t('wizard.emptyName'),
      })
      return Promise.resolve(null)
    }
    let created: string | null = null
    return this.#run(async () => {
      if ((await this.#dir.domains()).some((d) => d.name === name))
        throw new Error(adminDns.t('wizard.exists', { name: name as string }))
      await this.#dir.putDomain({
        name: name as string,
        tenant: input.tenant ?? null,
        kind: input.kind,
        ...(aliasOf ? { aliasOf } : {}),
      })
      created = name
      return {}
    }).then(() => created)
  }

  /** Opens the wizard on an existing domain. */
  resume(domain: string): Promise<boolean> {
    return this.#run(async () => ({ domain, step: 'dkim', keys: sortKeys(await this.#onboard.dkim(domain)) }))
  }

  #domain(): string {
    const d = this.state.domain
    if (d === null) throw new Error(adminDns.t('wizard.noDomain'))
    return d
  }

  generateKey(algorithm: DkimAlgorithm = 'rsa-sha256'): Promise<boolean> {
    return this.#run(async () => {
      const domain = this.#domain()
      await this.#onboard.generateDkim(domain, algorithm)
      return { keys: sortKeys(await this.#onboard.dkim(domain)) }
    })
  }

  /** The DNS records step; needs a DKIM key, since the records include it. */
  showRecords(): Promise<boolean> {
    if (!this.state.keys.some((k) => k.state !== 'retired')) {
      this.store.set({ error: adminDns.t('wizard.needKey') })
      return Promise.resolve(false)
    }
    return this.#run(async () => ({ step: 'records', records: await this.#onboard.records(this.#domain()) }))
  }

  /** Runs the live DNS check; also the re-check button. */
  check(): Promise<boolean> {
    return this.#run(async () => ({ step: 'doctor', report: await this.#onboard.doctor(this.#domain()) }))
  }

  /** The check that publishing ran. */
  showReport(report: DoctorReport): void {
    this.store.set({ step: 'doctor', report, error: null })
  }

  /** Done once every required record checks out, or when the operator accepts the failures (`anyway`). */
  finish(anyway = false): boolean {
    const report = this.state.report
    if (!anyway && !report?.ok) {
      this.store.set({ error: adminDns.t('wizard.notRight') })
      return false
    }
    this.store.set({ step: 'done', error: null })
    return true
  }

  back(): void {
    const i = STEPS.indexOf(this.state.step)
    if (i > 1) this.store.set({ step: STEPS[i - 1] as Step, error: null })
  }
}

/** Counts per status, for the doctor summary line. */
export function reportCounts(report: DoctorReport): Readonly<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const c of report.checks) out[c.status] = (out[c.status] ?? 0) + 1
  return out
}
