import type { JSX } from 'preact'
import { useState } from 'preact/hooks'
import {
  type LabelColor,
  type LabelDef,
  type LabelIcon,
  type LabelRef,
  type Labels,
  labelKeyword,
  labelsOn,
  sortedLabels,
} from '../../src/webmail/labels.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import type { Id } from '../../src/webmail/jmap/types.ts'
import { errorText } from '../../src/webmail/state/mail.ts'
import { type AppContext, useApp, useStore } from './hooks.ts'
import { Icon } from './icons.tsx'
import { useT } from './i18n.tsx'
import { labelsText } from './labels.i18n.ts'
import { DRAG_TYPE } from './sidebar.tsx'
import { type MenuEntry, openMenu } from './menu.tsx'

/** The custom properties a label's colour sets for `.label-chip` and the sidebar entries (see styles.css). */
export const labelStyle = (color: LabelColor): Record<string, string> => ({
  '--lc': `var(--label-${color})`,
  '--lc-ink': `var(--label-${color}-ink)`,
  '--lc-soft': `var(--label-${color}-soft)`,
})

const COLOR_NAME = {
  red: 'color.red',
  orange: 'color.orange',
  amber: 'color.amber',
  lime: 'color.lime',
  green: 'color.green',
  teal: 'color.teal',
  cyan: 'color.cyan',
  blue: 'color.blue',
  indigo: 'color.indigo',
  violet: 'color.violet',
  pink: 'color.pink',
  slate: 'color.slate',
} as const satisfies Record<LabelColor, keyof typeof labelsText.en>

const ICON_NAME = {
  tag: 'icon.tag',
  bookmark: 'icon.bookmark',
  star: 'icon.star',
  flag: 'icon.flag',
  heart: 'icon.heart',
  briefcase: 'icon.briefcase',
  home: 'icon.home',
  receipt: 'icon.receipt',
  cart: 'icon.cart',
  plane: 'icon.plane',
  people: 'icon.people',
  gift: 'icon.gift',
} as const satisfies Record<LabelIcon, keyof typeof labelsText.en>

/** The catalog keys of the colour and icon names. */
export const labelColorName = (color: LabelColor): (typeof COLOR_NAME)[LabelColor] => COLOR_NAME[color]
export const labelIconName = (icon: LabelIcon): (typeof ICON_NAME)[LabelIcon] => ICON_NAME[icon]

/** The search the sidebar runs for a label: by slug, so a rename leaves the link as it was. */
export const labelQuery = (slug: string): string => `label:${slug}`

/** A label with its icon; the name is always text, so the colour is never the only sign. */
export function LabelChip({ def }: { def: LabelDef }): JSX.Element {
  return (
    <span class="label-chip" style={labelStyle(def.color)} title={def.name}>
      <Icon name={def.icon} />
      <span class="label-name">{def.name}</span>
    </span>
  )
}

/** The chips of `refs`, at most `max` with a "+n" for the rest. */
export function LabelChips({ refs, max = 2 }: { refs: readonly LabelRef[]; max?: number }): JSX.Element | null {
  if (refs.length === 0) return null
  const rest = refs.slice(max)
  return (
    <span class="label-chips">
      {refs.slice(0, max).map((l) => (
        <LabelChip key={l.slug} def={l.def} />
      ))}
      {rest.length > 0 ? (
        <span class="label-chip label-more" title={rest.map((l) => l.def.name).join(', ')}>
          +{rest.length}
        </span>
      ) : null}
    </span>
  )
}

/** The user's labels, live; labels belong to the user's own mailbox, so a shared account has none. */
export function useLabels(): Labels {
  const { images, account } = useApp()
  const labels = useStore(images.store, (s) => s.settings.labels)
  return account === null ? labels : NO_LABELS
}

const NO_LABELS: Labels = {}

/** The chips of the labels on a message's keywords. */
export function useLabelsOn(keywords: Readonly<Record<string, true>>): LabelRef[] {
  return labelsOn(keywords, useLabels())
}

/** Whether labels can be applied here: the user's own account, a server that keeps settings, a folder that allows it. */
export function useCanLabel(): boolean {
  const { account, labels, model } = useApp()
  return useStore(model.store, () => account === null && labels.supported && model.rights.maySetKeywords)
}

/** The picker's entries for `targets`: a label with a check when every conversation has it, and where to manage them. */
export function labelItems(ctx: AppContext, targets: readonly Id[]): MenuEntry[] {
  const { labels, model, navigate } = ctx
  const list = labels.list()
  const emails = model.threadEmails(targets).flatMap((id) => model.emails.get(id) ?? [])
  const report = (p: Promise<unknown>): void => {
    p.catch((err) => model.notify(errorText(err), true))
  }
  const manage: MenuEntry = {
    label: list.length === 0 ? labelsText.t('picker.create') : labelsText.t('picker.manage'),
    icon: 'settings',
    run: () => navigate('#/settings/labels'),
  }
  if (list.length === 0) return [manage]
  return [
    ...list.map(({ slug, def }) => {
      const all = emails.length > 0 && emails.every((e) => e.keywords[labelKeyword(slug)] === true)
      return {
        label: def.name,
        dot: `var(--label-${def.color})`,
        checked: all,
        run: () => report(labels.apply(targets, slug, !all)),
      }
    }),
    '-',
    manage,
  ]
}

/** The control that opens the picker from the keyboard (`l`): the toolbar's Label button on screen, else the cursor row. */
export function openLabelPicker(ctx: AppContext): void {
  if (ctx.account !== null || !ctx.labels.supported || !ctx.model.rights.maySetKeywords) return
  const targets = ctx.model.targets()
  if (targets.length === 0) return
  const visible = (el: HTMLElement): boolean => el.offsetParent !== null
  const anchor =
    [...document.querySelectorAll<HTMLElement>('[data-labels-button]')].find(visible) ??
    document.querySelector<HTMLElement>('[data-menu-default]')
  const r = anchor?.getBoundingClientRect()
  openMenu(
    labelItems(ctx, targets),
    { x: r?.left ?? 40, y: (r?.bottom ?? 40) + 4 },
    {
      label: labelsText.t('action.title'),
      invoker: anchor ?? null,
      keyboard: true,
    },
  )
}

/** The toolbar's "Label" button. */
export function LabelButton({
  targets,
  extra = false,
}: {
  targets: () => readonly Id[]
  extra?: boolean
}): JSX.Element | null {
  const ctx = useApp()
  const canLabel = useCanLabel()
  const t = useT(labelsText)
  useStore(ctx.images.store, (s) => s.settings.labels)
  if (!canLabel) return null
  return (
    <button
      type="button"
      class={extra ? 'tool tool-extra' : 'tool'}
      data-labels-button=""
      title={`${t('action.title')} (l)`}
      aria-haspopup="menu"
      aria-keyshortcuts="l"
      onClick={(e) => {
        const ids = targets()
        if (ids.length === 0) return
        const el = e.currentTarget
        const r = el.getBoundingClientRect()
        openMenu(
          labelItems(ctx, ids),
          { x: r.left, y: r.bottom + 4 },
          {
            label: t('action.title'),
            invoker: el,
            keyboard: e.detail === 0,
          },
        )
      }}
    >
      <Icon name="tag" />
      <span class="tool-label">{t('action')}</span>
      <span class="tool-caret">
        <Icon name="down" />
      </span>
    </button>
  )
}

/** "Labels" in the sidebar: each label, a click shows the label's list; drop conversations on it to label them. */
export function LabelsSidebar({
  route,
  onPick,
}: {
  route: { readonly account?: string | undefined }
  onPick: () => void
}): JSX.Element | null {
  const ctx = useApp()
  const { model, labels, navigate } = ctx
  const t = useT(labelsText)
  const defs = useStore(ctx.images.store, (s) => s.settings.labels)
  const search = useStore(model.store, (s) => s.view.search)
  const [over, setOver] = useState<string | null>(null)
  if (route.account !== undefined || !labels.supported) return null
  const list = sortedLabels(defs)
  return (
    <>
      <h3 class="side-head" title={t('section.note')}>
        {t('section')}
      </h3>
      <ul class="folders labels" aria-label={t('section')}>
        {list.map(({ slug, def }) => {
          const current = search === labelQuery(slug)
          return (
            <li
              key={slug}
              class={`folder label-item${current ? ' current' : ''}${over === slug ? ' drop' : ''}`}
              data-label={slug}
              style={labelStyle(def.color)}
              onDragOver={(e) => {
                if (e.dataTransfer?.types.includes(DRAG_TYPE)) {
                  e.preventDefault()
                  // the message stays where it is
                  e.dataTransfer.dropEffect = 'copy'
                  setOver(slug)
                }
              }}
              onDragLeave={() => setOver((o) => (o === slug ? null : o))}
              onDrop={(e) => {
                e.preventDefault()
                setOver(null)
                const emails = e.dataTransfer?.getData(DRAG_TYPE)
                if (emails) labels.apply(JSON.parse(emails) as string[], slug, true).catch(() => {})
              }}
            >
              <button
                type="button"
                class="folder-link"
                title={t('section.note')}
                aria-current={current ? 'page' : undefined}
                onClick={() => {
                  navigate(formatRoute({ kind: 'mail', mailboxId: null, search: labelQuery(slug), thread: null }))
                  onPick()
                }}
              >
                <Icon name={def.icon} />
                <span class="name">{def.name}</span>
              </button>
            </li>
          )
        })}
      </ul>
      <button
        type="button"
        class="link new-folder"
        onClick={() => {
          navigate('#/settings/labels')
          onPick()
        }}
      >
        <Icon name={list.length === 0 ? 'plus' : 'settings'} /> {list.length === 0 ? t('new.label') : t('manage')}
      </button>
    </>
  )
}

/** The note above a label's list, saying what the list holds. */
export function LabelViewNote(): JSX.Element | null {
  const ctx = useApp()
  const t = useT(labelsText)
  const search = useStore(ctx.model.store, (s) => s.view.search)
  const defs = useStore(ctx.images.store, (s) => s.settings.labels)
  if (ctx.account !== null) return null
  const slug = Object.keys(defs).find((s) => labelQuery(s) === search)
  if (slug === undefined) return null
  const def = defs[slug] as LabelDef
  return (
    <div class="label-view-note" style={labelStyle(def.color)}>
      <LabelChip def={def} /> <span>{t('view.note')}</span>
    </div>
  )
}
