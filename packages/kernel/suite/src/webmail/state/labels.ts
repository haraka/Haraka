import type { Id, QueryResponse, SetResponse } from '../jmap/types.ts'
import {
  type LabelColor,
  type LabelDef,
  type LabelIcon,
  type LabelRef,
  type Labels,
  labelKeyword,
  MAX_LABELS,
  newSlug,
  sameName,
  sortedLabels,
} from '../labels.ts'
import { parse } from '../sieve-rules.ts'
import { listScripts, scriptSource, supportsFilters } from './filters.ts'
import type { RemoteImagesModel } from './images.ts'
import type { MailModel } from './mail.ts'

/** Why a label was not saved: a name in use, or the cap of labels reached. */
export class LabelError extends Error {
  readonly reason: 'duplicate' | 'limit'

  constructor(reason: 'duplicate' | 'limit') {
    super(reason)
    this.reason = reason
  }
}

/** Ids per `Email/query` page when the messages of a label are listed. */
const PAGE = 500

/**
 * The user's labels: definitions in `WebmailSettings.labels` (through `images`, which holds the settings), applied
 * as the keyword `$label.<slug>` to messages of the user's own account.
 */
export class LabelsModel {
  readonly #images: RemoteImagesModel
  readonly #mail: MailModel

  constructor(images: RemoteImagesModel, mail: MailModel) {
    this.#images = images
    this.#mail = mail
    mail.labelDefs = () => this.labels
  }

  /** Whether the server keeps settings, so labels have a place to live. */
  get supported(): boolean {
    return this.#images.supported
  }

  get labels(): Labels {
    return this.#images.settings.labels
  }

  list(): LabelRef[] {
    return sortedLabels(this.labels)
  }

  /** Makes a label and returns its slug. */
  async create(name: string, color: LabelColor, icon: LabelIcon): Promise<string> {
    const trimmed = name.trim()
    if (Object.keys(this.labels).length >= MAX_LABELS) throw new LabelError('limit')
    if (this.#nameTaken(trimmed, null)) throw new LabelError('duplicate')
    const slug = newSlug(trimmed, (s) => s in this.labels)
    await this.#images.saveLabel(slug, { name: trimmed, color, icon })
    return slug
  }

  /** Renames or recolours a label; its keyword, and so every message and Sieve rule, stays as it is. */
  async update(slug: string, patch: Partial<LabelDef>): Promise<void> {
    const def = this.labels[slug]
    if (def === undefined) return
    const next = { ...def, ...patch, name: (patch.name ?? def.name).trim() }
    if (this.#nameTaken(next.name, slug)) throw new LabelError('duplicate')
    await this.#images.saveLabel(slug, next)
  }

  #nameTaken(name: string, except: string | null): boolean {
    return Object.entries(this.labels).some(([slug, d]) => slug !== except && sameName(d.name, name))
  }

  /** Adds or removes the label on the conversations, as any keyword change: undoable, shown at once. */
  apply(reps: readonly Id[], slug: string, on: boolean): Promise<void> {
    const def = this.labels[slug]
    return def === undefined
      ? Promise.resolve()
      : this.#mail.setKeyword(reps, labelKeyword(slug), on, { label: def.name })
  }

  /** The ids of every message with the label, in every folder. */
  async #messages(slug: string): Promise<Id[]> {
    const ids: Id[] = []
    for (;;) {
      const page = await this.#mail.client.call<QueryResponse>('Email/query', {
        filter: { hasKeyword: labelKeyword(slug) },
        position: ids.length,
        limit: PAGE,
      })
      for (const id of page.ids) ids.push(id)
      if (page.ids.length < PAGE) return ids
    }
  }

  /**
   * The names of the filter rules that add the label, and of the scripts written by hand that name its keyword, for the
   * delete confirmation. A server without Sieve has none.
   */
  async usedBy(slug: string): Promise<string[]> {
    const client = this.#mail.client
    if (!supportsFilters(client)) return []
    const keyword = labelKeyword(slug)
    const out: string[] = []
    for (const script of await listScripts(client)) {
      const source = await scriptSource(client, script)
      if (!source.includes(keyword)) continue
      const rules = parse(source)
      if (rules === null) out.push(script.name ?? script.id)
      else
        for (const rule of rules)
          if (rule.actions.some((a) => a.kind === 'label' && a.slug === slug)) out.push(rule.name)
    }
    return out
  }

  /** How many messages carry the label, Trash and Junk included, for the delete confirmation. */
  async count(slug: string): Promise<number> {
    const res = await this.#mail.client.call<QueryResponse>('Email/query', {
      filter: { hasKeyword: labelKeyword(slug) },
      limit: 0,
      calculateTotal: true,
    })
    return res.total ?? 0
  }

  /**
   * Deletes the label: its keyword comes off every message first, then the definition goes. A run that stops leaves
   * the definition, so deleting again finishes it. Messages the user may not change keep the keyword.
   */
  async remove(slug: string): Promise<void> {
    const keyword = labelKeyword(slug)
    const ids = await this.#messages(slug)
    const batch = Math.max(1, this.#mail.client.core.maxObjectsInSet)
    for (let i = 0; i < ids.length; i += batch) {
      const update = Object.fromEntries(ids.slice(i, i + batch).map((id) => [id, { [`keywords/${keyword}`]: null }]))
      await this.#mail.client.call<SetResponse<unknown>>('Email/set', { update })
    }
    await this.#images.saveLabel(slug, null)
    if (ids.length > 0) await this.#mail.resync()
  }
}
