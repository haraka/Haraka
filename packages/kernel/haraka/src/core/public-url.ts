/** Whether `host` (a URL's `hostname`: lowercase, no port) is one of this server's own names. */
export type OwnHost = (host: string) => Promise<boolean>

/** The local mail domain a request's host belongs to (the host itself or a parent of it), or null when it belongs to none. */
export type LocalDomainOf = (host: string) => Promise<string | null>

/**
 * The base for the absolute URLs of a response to `request` (a JMAP session's apiUrl, an MCP resource): the request's
 * origin when its host is one of the server's own names, so a client on any of them stays on its origin (browser CSP,
 * host-only cookies). Another Host gets `publicUrl`: a forged Host header never names the server's URLs. Without a
 * `publicUrl` every request gets its own origin.
 */
export async function publicBase(request: Request, publicUrl?: string, ownHost?: OwnHost): Promise<string> {
  const url = new URL(request.url)
  if (!publicUrl || (await ownHost?.(url.hostname))) return url.origin
  return publicUrl.replace(/\/$/, '')
}

/** The request's host when it is one of the server's own names, else null: a forged Host header never names a page. */
export async function ownHostname(request: Request, ownHost: OwnHost | undefined): Promise<string | null> {
  const host = new URL(request.url).hostname
  return ownHost && (await ownHost(host)) ? host : null
}

/**
 * What a page calls this server in its answer to `request`: `<host> mail` (or `<host> admin`) when the request's host
 * is one of the server's own names, so each host of a server serving several domains shows its own; else `fallback`
 * (the configured title).
 */
export async function hostTitle(
  request: Request,
  ownHost: OwnHost | undefined,
  fallback: string,
  kind = 'mail',
): Promise<string> {
  const host = await ownHostname(request, ownHost)
  return host === null ? fallback : `${host} ${kind}`
}
