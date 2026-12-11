import { createSanitiser, FRAME_SANDBOX } from '#webmail/sanitise'
import DOMPurify from 'dompurify'
import { obscure } from '../../src/lists/archive-render.ts'

const purify = DOMPurify(window)
// The server shortened the addresses in the source; these catch the ones the HTML parser decodes from entities.
purify.addHook('uponSanitizeAttribute', (_node, data) => {
  data.attrValue = obscure(data.attrValue)
})
purify.addHook('beforeSanitizeElements', (node) => {
  if (node.nodeType === Node.TEXT_NODE) node.textContent = obscure(node.textContent ?? '')
})
const sanitise = createSanitiser(purify)

/**
 * Keeps the frame as tall as its document, so the page scrolls and the frame never does. Reading the document needs
 * `allow-same-origin`; the sandbox still runs no script in it. The 2px are the frame's top and bottom border.
 */
function fit(frame: HTMLIFrameElement) {
  const root = (frame.contentDocument as Document).documentElement
  const resize = () => {
    frame.style.height = `${Math.ceil(root.getBoundingClientRect().height) + 2}px`
  }
  resize()
  new ResizeObserver(resize).observe(root)
}

for (const post of document.querySelectorAll<HTMLElement>('div.post[data-html]')) {
  const frame = document.createElement('iframe')
  frame.className = 'html'
  frame.setAttribute('sandbox', FRAME_SANDBOX)
  frame.title = 'Message'
  frame.addEventListener('load', () => fit(frame))
  frame.srcdoc = sanitise(post.dataset.html ?? '', { allowRemote: false }).document
  post.replaceChildren(frame)
}
