import type { ProgressFetch } from '../../src/webmail/jmap/client.ts'

/**
 * An upload that reports its progress: `fetch` cannot, XMLHttpRequest can. It answers with a `Response`, so the JMAP
 * client treats it like any other request.
 */
export const xhrFetch: ProgressFetch = (url, init, onProgress) =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(init.method ?? 'POST', url)
    xhr.withCredentials = init.credentials === 'include'
    for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>))
      xhr.setRequestHeader(name, value)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total)
    }
    xhr.onload = () =>
      resolve(
        new Response(xhr.responseText, {
          status: xhr.status,
          headers: { 'content-type': xhr.getResponseHeader('content-type') ?? 'application/json' },
        }),
      )
    xhr.onerror = () => reject(new TypeError('network error'))
    xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'))
    const abort = (): void => xhr.abort()
    if (init.signal?.aborted) return abort()
    init.signal?.addEventListener('abort', abort, { once: true })
    xhr.send(init.body)
  })
