import type { RefObject } from 'preact'
import {
  type Accent,
  ACCENTS,
  DENSITIES,
  type Density,
  PANES,
  type Pane,
  THEMES,
  type Theme,
} from '../../src/webmail/appearance.ts'
import { emptyDraft } from '../../src/webmail/compose.ts'
import { labelKeyword } from '../../src/webmail/labels.ts'
import { formatRoute } from '../../src/webmail/routes.ts'
import { folderPath } from '../../src/webmail/folders.ts'
import { type KeyGroups, shortcutKeys } from '../../src/webmail/keys.ts'
import type { Searchable } from '../../src/webmail/palette.ts'
import { appearance, setAppearance } from './appearance.ts'
import { CHOICE_LABEL } from './appearance-labels.ts'
import type { AppContext } from './hooks.ts'
import { roleIcon } from './icons.tsx'
import { labelQuery } from './labels.tsx'
import { labelsText } from './labels.i18n.ts'
import { palette } from './palette.i18n.ts'
import { settingsTabs } from './settings.tsx'
import { snooze } from '../../src/webmail/snooze.i18n.ts'
import { openSnooze } from './snooze.tsx'
import { settingsText } from './settings.i18n.ts'
import { shell } from './shell.i18n.ts'
import { COMPOSE_WINDOW_LABEL, COMPOSE_WINDOWS, composeWindow, setComposeWindow } from './theme.ts'

export interface PaletteCommand extends Searchable {
  /** The heading it is listed under when no query narrows the list. */
  readonly group: string
  readonly icon?: string
  /** The keyboard shortcut of the same action, as the shortcuts table writes it. */
  readonly hint?: string
  /** The choice of a setting that is the one in force. */
  readonly current?: boolean
  readonly run: () => unknown
}

/** What a command needs of the running app. */
export interface CommandEnv {
  readonly app: AppContext
  readonly search: RefObject<HTMLInputElement | null>
  readonly showHelp: () => void
  readonly signOut: () => void
}

const keys = (...groups: KeyGroups): string => shortcutKeys(groups)

/** A group of commands, in the order the palette lists them. A feature adds its commands by adding a function here. */
type Provider = (env: CommandEnv) => PaletteCommand[]

/** Snooze the conversation the toolbar acts on, and bring back what is snoozed; only where the account can snooze. */
function snoozeCommands(app: AppContext): PaletteCommand[] {
  const { model } = app
  if (model.maxSnooze <= 0 || !model.rights.mayRemoveItems) return []
  const group = shell.t('app.mail')
  const keywords = snooze.t('kw.snooze')
  return [
    {
      id: 'snooze',
      title: snooze.t('action.snoozeUntil'),
      keywords,
      group,
      icon: 'snooze',
      hint: keys(['b']),
      run: () => openSnooze(model),
    },
    ...(model.inSnoozed
      ? [
          {
            id: 'unsnooze',
            title: snooze.t('action.unsnooze'),
            keywords,
            group,
            icon: 'undo',
            run: () => model.unsnooze(),
          },
        ]
      : []),
  ]
}

const mailCommands: Provider = ({ app, search }) => {
  const group = shell.t('app.mail')
  return [
    {
      id: 'compose',
      title: palette.t('cmd.compose'),
      keywords: palette.t('kw.compose'),
      group,
      icon: 'compose',
      hint: keys(['c']),
      run: () => app.compose(emptyDraft(app.own.state.identities[0])),
    },
    ...snoozeCommands(app),
    {
      id: 'search',
      title: shell.t('search.mail'),
      keywords: palette.t('kw.search'),
      group,
      icon: 'search',
      hint: keys(['/']),
      run: () => search.current?.focus(),
    },
  ]
}

const FOLDER_KEYS: Readonly<Record<string, string>> = {
  inbox: keys(['g>i']),
  drafts: keys(['g>d']),
  sent: keys(['g>s']),
  archive: keys(['g>a']),
  trash: keys(['g>t']),
}

const folderCommands: Provider = ({ app }) => {
  const { tree, mailboxes } = app.own.state
  return tree.map(({ mailbox: m }) => ({
    id: `folder:${m.id}`,
    title: palette.t('cmd.goTo', { place: folderPath(m, mailboxes) }),
    keywords: palette.t('kw.go'),
    group: palette.t('group.go'),
    icon: roleIcon(m.role),
    ...(m.role !== null && FOLDER_KEYS[m.role] !== undefined ? { hint: FOLDER_KEYS[m.role] as string } : {}),
    run: () => app.navigate(`#/mailbox/${m.id}`),
  }))
}

const appCommands: Provider = ({ app }) => {
  const apps = [
    { id: 'calendar', available: app.calendar.available, label: shell.t('app.calendar'), hint: keys(['g>c']) },
    { id: 'contacts', available: app.contacts.available, label: shell.t('app.contacts'), hint: keys(['g>p']) },
    { id: 'files', available: app.files.available, label: shell.t('app.files'), hint: keys(['g>f']) },
  ]
  return apps
    .filter((a) => a.available)
    .map((a) => ({
      id: `app:${a.id}`,
      title: palette.t('cmd.goTo', { place: a.label }),
      keywords: palette.t('kw.go'),
      group: palette.t('group.go'),
      icon: a.id,
      hint: a.hint,
      run: () => app.navigate(`#/${a.id}`),
    }))
}

const settingsCommands: Provider = ({ app }) => {
  const group = shell.t('settings.label')
  return [
    {
      id: 'settings',
      title: palette.t('cmd.settings'),
      keywords: palette.t('kw.settings'),
      group,
      icon: 'settings',
      run: () => app.navigate('#/settings'),
    },
    ...settingsTabs(app.smime).map(([id, label]) => ({
      id: `settings:${id}`,
      title: palette.t('cmd.settingsPage', { page: settingsText.t(label) }),
      keywords: palette.t('kw.settings'),
      group,
      icon: 'settings',
      run: () => app.navigate(`#/settings/${id}`),
    })),
  ]
}

interface Choice {
  readonly key: 'theme' | 'density' | 'pane' | 'accent'
  readonly setting: string
  readonly values: readonly string[]
  readonly label: (value: string) => string
}

const appearanceCommands: Provider = () => {
  const now = appearance.get()
  const group = shell.t('menu.appearance')
  const choices: readonly Choice[] = [
    {
      key: 'theme',
      setting: shell.t('appearance.theme'),
      values: THEMES,
      label: (v) => shell.t(CHOICE_LABEL.theme[v as Theme]),
    },
    {
      key: 'density',
      setting: shell.t('appearance.density'),
      values: DENSITIES,
      label: (v) => shell.t(CHOICE_LABEL.density[v as Density]),
    },
    {
      key: 'pane',
      setting: shell.t('appearance.pane'),
      values: PANES,
      label: (v) => shell.t(CHOICE_LABEL.pane[v as Pane]),
    },
    {
      key: 'accent',
      setting: settingsText.t('appearance.accent'),
      values: ACCENTS,
      label: (v) => settingsText.t(`accent.${v as Accent}`),
    },
  ]
  const appearanceChoices = choices.flatMap((choice) =>
    choice.values.map((value) => ({
      id: `appearance:${choice.key}:${value}`,
      title: palette.t('cmd.setting', { name: choice.setting, value: choice.label(value) }),
      keywords: palette.t('kw.appearance'),
      group,
      icon: 'appearance',
      current: now[choice.key] === value,
      run: () => setAppearance({ [choice.key]: value }),
    })),
  )
  const composeKeywords = [palette.t('kw.appearance'), palette.t('kw.composeWindow')].join(' ')
  const composeNow = composeWindow()
  const composeChoices = COMPOSE_WINDOWS.map((value) => ({
    id: `appearance:composeWindow:${value}`,
    title: palette.t('cmd.setting', {
      name: settingsText.t('appearance.composeWindow'),
      value: settingsText.t(COMPOSE_WINDOW_LABEL[value]),
    }),
    keywords: composeKeywords,
    group,
    icon: 'compose',
    current: composeNow === value,
    run: () => setComposeWindow(value),
  }))
  return [...appearanceChoices, ...composeChoices]
}

const generalCommands: Provider = ({ showHelp, signOut }) => {
  const group = palette.t('group.general')
  return [
    {
      id: 'shortcuts',
      title: palette.t('cmd.shortcuts'),
      keywords: palette.t('kw.shortcuts'),
      group,
      icon: 'help',
      hint: keys(['?']),
      run: showHelp,
    },
    {
      id: 'signOut',
      title: shell.t('menu.signOut'),
      keywords: palette.t('kw.signOut'),
      group,
      icon: 'logout',
      run: signOut,
    },
  ]
}

/** "Label as", "Remove label" and "Go to label", for the user's own mailbox only. */
const labelCommands: Provider = ({ app }) => {
  if (app.account !== null || !app.labels.supported) return []
  const keywords = labelsText.t('kw.label')
  const { model } = app
  const targets = model.targets()
  const carried = model.threadEmails(targets).flatMap((id) => model.emails.get(id) ?? [])
  const mayLabel = model.rights.maySetKeywords && targets.length > 0
  return app.labels.list().flatMap(({ slug, def }) => {
    const has = carried.length > 0 && carried.every((e) => e.keywords[labelKeyword(slug)] === true)
    return [
      {
        id: `label:go:${slug}`,
        title: labelsText.t('cmd.goTo', { name: def.name }),
        keywords,
        group: labelsText.t('section'),
        icon: def.icon,
        run: () => app.navigate(formatRoute({ kind: 'mail', mailboxId: null, search: labelQuery(slug), thread: null })),
      },
      ...(mayLabel
        ? [
            {
              id: `label:${has ? 'remove' : 'add'}:${slug}`,
              title: labelsText.t(has ? 'cmd.unlabel' : 'cmd.labelAs', { name: def.name }),
              keywords,
              group: labelsText.t('section'),
              icon: def.icon,
              hint: keys(['l']),
              run: () => app.labels.apply(targets, slug, !has),
            },
          ]
        : []),
    ]
  })
}

const PROVIDERS: readonly Provider[] = [
  mailCommands,
  folderCommands,
  appCommands,
  settingsCommands,
  appearanceCommands,
  generalCommands,
  labelCommands,
]

/** Every command the palette offers now: the folders of the account, the apps the server has, the current choices. */
export const commands = (env: CommandEnv): PaletteCommand[] => PROVIDERS.flatMap((provider) => provider(env))
