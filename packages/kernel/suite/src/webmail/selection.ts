/**
 * Picking several rows, after the desktop file managers: a click anchors, Cmd/Ctrl-click toggles and anchors,
 * Shift-click selects from the anchor to the row.
 */
export interface Selection<T> {
  readonly selected: ReadonlySet<T>
  readonly anchor: T | null
  /**
   * The selection when the anchor was set. A range is added to this, not to the current selection, so a second
   * Shift-click moves the range end instead of growing the range.
   */
  readonly base: ReadonlySet<T>
}

/** `add` is a toggle that never deselects: a long press on a phone. */
export type SelectHow = 'click' | 'toggle' | 'add' | 'range'

export const NO_SELECTION: Selection<never> = { selected: new Set(), anchor: null, base: new Set() }

const anchored = <T>(selected: ReadonlySet<T>, anchor: T): Selection<T> => ({ selected, anchor, base: selected })

/**
 * The selection after a pick of `id`. `order` is the list as shown; `undefined` marks a row not loaded yet, which a
 * range skips rather than fetching the whole list.
 */
export function select<T>(sel: Selection<T>, how: SelectHow, id: T, order: readonly (T | undefined)[]): Selection<T> {
  switch (how) {
    case 'click':
      return anchored(new Set(), id)
    case 'toggle': {
      const selected = new Set(sel.selected)
      if (!selected.delete(id)) selected.add(id)
      return anchored(selected, id)
    }
    case 'add':
      return anchored(new Set(sel.selected).add(id), id)
    case 'range': {
      const from = sel.anchor === null ? -1 : order.indexOf(sel.anchor)
      const to = order.indexOf(id)
      if (from === -1 || to === -1) return select(sel, 'add', id, order)
      const selected = new Set(sel.base)
      for (const x of order.slice(Math.min(from, to), Math.max(from, to) + 1)) if (x !== undefined) selected.add(x)
      return { ...sel, selected }
    }
  }
}
