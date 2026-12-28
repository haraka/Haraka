const KEY = 'webmail.push.off'

/** True once the person turned notifications off on this device: the page then neither subscribes nor shows its own system notices. */
export const pushOff = (): boolean => localStorage.getItem(KEY) !== null

export function setPushOff(off: boolean): void {
  if (off) localStorage.setItem(KEY, '1')
  else localStorage.removeItem(KEY)
}
