import type { Infer, Shape } from '@haraka/config/schema'

/** `dav.ini`. */
export const davConfigShape = {
  main: {
    /** Basic credentials over plain http (development only). */
    allow_insecure: 'bool=false',
  },
  limits: {
    /** CALDAV:/CARDDAV:max-resource-size. */
    max_resource_size: 'bytes=10MB',
    /** Calendars plus address books per account. */
    max_collections: 'int=100',
    /** Calendar objects or contacts per collection. */
    max_objects_per_collection: 'int=100000',
    /** Responses per REPORT or sync-collection page; beyond it 507 DAV:number-of-matches-within-limits (RFC 6578 §3.6). */
    max_results: 'int=5000',
    /** Instances one expansion may produce (CALDAV expand, free-busy, JMAP expandRecurrences). */
    max_instances: 'int=10000',
  },
  index: {
    /** The instance index window around now (09 §4); outside it time-range queries re-check with the expander. */
    past: 'duration=730d',
    /** How far ahead of now the instance index reaches. */
    future: 'duration=730d',
  },
  calendar: {
    /** Name of the calendar a new account gets. */
    default_name: 'string=Calendar',
    /** IANA zone for the default calendar and floating times; empty = UTC. */
    default_timezone: 'string=',
  },
  addressbook: {
    /** Name of the address book a new account gets. */
    default_name: 'string=Contacts',
  },
  /** `/dav/files`: WebDAV access to the account's files. */
  files: {
    /** Serve `/dav/files`; needs the files service. */
    enabled: 'bool=true',
    /** Members one Depth 1 PROPFIND lists; beyond it the answer ends with 507 DAV:number-of-matches-within-limits. */
    max_propfind_members: 'int=10000',
    /** The default and the longest lifetime of a WebDAV lock; Office renews it about every three minutes. */
    lock_timeout: 'duration=1h',
    /** Uploads one user runs at once; another one is 503 with Retry-After. */
    max_concurrent_transfers: 'int=16',
  },
  scheduling: {
    /** Send iTIP by mail (RFC 6047) for external attendees and organizers. */
    imip: 'bool=true',
    /**
     * Incoming iTIP mail: `updates` applies REPLY/CANCEL/REQUEST to events already in a calendar and leaves new
     * invitations for the user; `all` also adds new invitations as needs-action; `off` applies nothing.
     */
    inbound: 'enum:off|updates|all=updates',
    /** Apply incoming iTIP only from mail whose From is DMARC/DKIM-aligned (RFC 6047 §5). */
    require_aligned: 'bool=true',
  },
} as const satisfies Shape

export type DavConfig = Infer<typeof davConfigShape>
