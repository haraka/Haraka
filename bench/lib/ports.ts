/**
 * The bench's fixed ports. All sit below Linux's ephemeral range (32768–60999): a server bound to a port inside it
 * can find the port taken by a load generator's source port, and the bind fails with EADDRINUSE.
 */
export const V4_PORT_BASE = 24500
export const V3_PORT_BASE = 24525
/** conformance/imap/perf.ts as bench/suite.ts runs it. */
export const IMAP_PERF_PORT = 24600
export const MAILBOX_PORT = 24700
