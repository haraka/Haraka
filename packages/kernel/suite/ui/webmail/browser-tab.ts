import { TabBadge } from './tab-badge.ts'

const SIZE = 64
const RED = '#dc2626'

interface SiteIcon {
  /** The `href` attribute as the page has it, to put back. */
  readonly href: string
  readonly type: string
  readonly image: Promise<HTMLImageElement>
}

let site: SiteIcon | null = null
/** Counts draws, so one that a newer label has superseded is dropped. */
let drawn = 0

/** The page's own icon (`index.html`'s `<link rel="icon">`), loaded once from its URL, which the app's logo already fetched. */
function siteIcon(link: HTMLLinkElement): SiteIcon {
  if (site !== null) return site
  const image = new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => reject(new Error('the icon did not load'))
    img.src = link.href
  })
  site = { href: link.getAttribute('href') ?? '', type: link.type, image }
  return site
}

/** The site icon with `label` on a red badge at its lower right corner, as a PNG data URL. */
function withBadge(img: HTMLImageElement, label: string): string | null {
  const canvas = document.createElement('canvas')
  canvas.width = SIZE
  canvas.height = SIZE
  const ctx = canvas.getContext('2d')
  if (ctx === null) return null
  ctx.drawImage(img, 0, 0, SIZE, SIZE)
  const r = SIZE * 0.3
  const c = SIZE - r - SIZE * 0.03
  ctx.beginPath()
  ctx.arc(c, c, r, 0, 2 * Math.PI)
  ctx.fillStyle = RED
  ctx.fill()
  // a white ring keeps the badge apart from a dark icon
  ctx.strokeStyle = '#fff'
  ctx.lineWidth = SIZE * 0.05
  ctx.stroke()
  ctx.fillStyle = '#fff'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.font = `700 ${label.length > 2 ? SIZE * 0.25 : SIZE * 0.34}px system-ui, sans-serif`
  ctx.fillText(label, c, c + SIZE * 0.02)
  return canvas.toDataURL('image/png')
}

/** Swaps the tab icon for the badge, or back for the site icon (`null`). */
async function show(label: string | null): Promise<void> {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
  if (link === null) return
  const icon = siteIcon(link)
  const at = ++drawn
  if (label === null) {
    link.setAttribute('href', icon.href)
    link.type = icon.type
    return
  }
  // without the icon (it did not load) the tab keeps it and the title carries the count
  const img = await icon.image.catch(() => null)
  if (img === null || at !== drawn) return
  const url = withBadge(img, label)
  if (url === null) return
  link.setAttribute('href', url)
  link.type = 'image/png'
}

export const tabBadge = new TabBadge({
  title: (text) => {
    document.title = text
  },
  icon: (label) => {
    void show(label)
  },
})
