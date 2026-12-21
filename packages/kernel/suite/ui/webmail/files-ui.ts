import type { Id } from '../../src/webmail/jmap/types.ts'
import { Store } from '../../src/webmail/state/store.ts'

/** A dialog of the Files screen; the sidebar, the menus and the shortcuts open them from outside the screen. */
export type FilesDialog =
  | { readonly kind: 'move'; readonly ids: readonly Id[] }
  | { readonly kind: 'copy'; readonly ids: readonly Id[] }
  | {
      readonly kind: 'destroy'
      readonly ids: readonly Id[]
      readonly names: readonly string[]
      readonly sharee: boolean
    }
  | { readonly kind: 'empty'; readonly count: number }
  | {
      readonly kind: 'quota'
      readonly fits: readonly File[]
      readonly left: readonly File[]
      readonly free: number
      readonly onFit: () => void
    }

export const filesUi = new Store<{ dialog: FilesDialog | null }>({ dialog: null })

export const openFilesDialog = (dialog: FilesDialog): void => filesUi.set({ dialog })
export const closeFilesDialog = (): void => filesUi.set({ dialog: null })

let picker: (() => void) | null = null

/** The Files screen registers how to open the file picker; `null` when it is not on screen. */
export function setPicker(open: (() => void) | null): void {
  picker = open
}

/** Opens the system file picker (a click on a hidden input must come from a user gesture, so callers are handlers). */
export const pickFiles = (): void => picker?.()

/** The drag type of items dragged inside the Files list. */
export const FILES_DRAG = 'application/x-webmail-files'
