/**
 * The keys of a tablist (WAI-ARIA tabs, activation by Enter or Space): the arrows, Home and End move the focus
 * between its tabs. The arrows are also the list's next and previous commands; here they belong to the tabs.
 */
export function tabKeys(e: KeyboardEvent, orientation: 'horizontal' | 'vertical'): void {
  const [back, forward] = orientation === 'vertical' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight']
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
  const tabs = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role=tab]')]
  const at = tabs.indexOf(e.target as HTMLElement)
  if (at < 0) return
  const to = { [back]: at - 1, [forward]: at + 1, Home: 0, End: tabs.length - 1 }[e.key]
  if (to === undefined) return
  e.preventDefault()
  e.stopPropagation()
  tabs.at(to % tabs.length)?.focus()
}
