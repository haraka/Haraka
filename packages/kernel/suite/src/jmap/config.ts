import type { Infer, Shape } from '@haraka/config/schema'

/** `jmap.ini`. Limits are the RFC 8620 §2 core capability values. */
export const jmapConfigShape = {
  main: {
    /**
     * Base URL for the session's URLs (`https://mail.example.com`) when a request's Host is not one of this server's
     * names (config/me, the static site's hosts, a name on its certificates, a local mail domain), e.g. behind a
     * reverse proxy that rewrites Host. A request on one of its names gets URLs on its own origin. Empty = each
     * request's origin.
     */
    public_url: 'string=',
    /** Hostname for generated Message-IDs. */
    hostname: 'string=localhost',
    /** Allow credentials over plain http (development only). */
    allow_insecure: 'bool=false',
  },
  limits: {
    /** The largest blob a request holds in memory (attachments, Blob/upload, contact media, Sieve scripts); with files, an upload may be up to `files.ini [limits] max_file_size`. */
    max_size_upload: 'bytes=50MB',
    /** maxConcurrentUpload per account. */
    max_concurrent_upload: 'int=4',
    /** maxSizeRequest: the largest API request body. */
    max_size_request: 'bytes=10MB',
    /** maxConcurrentRequests per account. */
    max_concurrent_requests: 'int=4',
    /** maxCallsInRequest: method calls per request. */
    max_calls_in_request: 'int=32',
    /** maxObjectsInGet: ids per /get. */
    max_objects_in_get: 'int=500',
    /** maxObjectsInSet: creates, updates and destroys per /set. */
    max_objects_in_set: 'int=500',
    /** Idle accounts are dropped from memory after this. */
    account_idle: 'duration=10m',
  },
  /** draft-ietf-jmap-calendars-35; needs the groupware service. */
  calendars: {
    /** Offer the JMAP calendars capability. */
    enabled: 'bool=true',
  },
  /** draft-ietf-jmap-filenode-22 (experimental); needs the files service. */
  files: {
    /** Offer the JMAP FileNode capability. */
    enabled: 'bool=true',
    /** Octets an account may hold in uploads that no file references yet; more is refused with 413. */
    max_pending_upload: 'bytes=10GB',
  },
  /** Public booking pages at `/book/<slug>` (served by the webmail); need `[calendars]` and the key-value service. */
  booking: {
    /** Offer the `BookingPage` capability and answer booking pages. */
    enabled: 'bool=true',
    /** Base URL of the booking links (`https://mail.example.com`) for a request whose host is not one of the server's own names, and the scheme and port of the pages' URLs in the JMAP session; empty: `[main] public_url`, else the request's origin. */
    public_url: 'string=',
    /** Bookings, cancellations and moves from one client IP per window; 0 = no limit. */
    per_ip: 'int=10',
    /** The same, for one page from everyone; 0 = no limit. */
    per_page: 'int=50',
    window: 'duration=1h',
    /** Bookings one visitor address may hold on one page that have not ended; 0 = no limit. */
    open_per_email: 'int=3',
  },
  push: {
    /** Seconds between EventSource pings the server sends when the client asks for none. */
    max_ping: 'int=300',
    /** PushSubscription lifetime cap (RFC 8620 §7.2). */
    max_subscription_age: 'duration=7d',
    /**
     * VAPID (RFC 8292, RFC 9749) P-256 key pair, base64url raw. Empty: the install's `data/vapid.json` (made at first
     * start, mode 0600), so browsers' push subscriptions survive a restart.
     */
    vapid_public_key: 'string=',
    /** The private half of the VAPID key pair. */
    vapid_private_key: 'secret?',
    /** VAPID `sub` claim: a `mailto:` or `https:` contact for push services. Empty: `mailto:postmaster@<me>`. */
    vapid_subject: 'string=',
    /** Push endpoints over plain http (tests and private push services only). */
    allow_http_push: 'bool=false',
    /** CIDRs a push endpoint may resolve to although not public (a private push relay); empty: public addresses only. */
    allow: 'list=',
  },
} as const satisfies Shape

export type JmapConfig = Infer<typeof jmapConfigShape>
