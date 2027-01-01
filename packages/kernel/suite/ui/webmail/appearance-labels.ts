import type { Density, Pane, Theme } from '../../src/webmail/appearance.ts'

/** The catalog key (of the shell's namespace) naming each choice, in the quick menu and in Settings. */
export const CHOICE_LABEL = {
  theme: { system: 'theme.system', light: 'theme.light', dark: 'theme.dark' },
  density: { comfortable: 'density.comfortable', compact: 'density.compact' },
  pane: { off: 'pane.off', right: 'pane.right', bottom: 'pane.bottom' },
} as const satisfies { theme: Record<Theme, string>; density: Record<Density, string>; pane: Record<Pane, string> }
