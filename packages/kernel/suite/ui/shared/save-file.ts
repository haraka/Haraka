/**
 * Saves `blob` as a download named `name`. The link is in the document for its click, which some browsers require,
 * and its URL outlives the click by a minute: revoked sooner, a large download can be cut off.
 */
export function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.rel = 'noopener'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}
