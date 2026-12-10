/**
 * The cancellation convention for every package:
 * - an async I/O method takes `signal?: AbortSignal` as its LAST parameter (store, search, DNS, blob, directory);
 * - a method that already takes an options bag takes it as `opts.signal` instead, never both;
 * - hooks never take a signal parameter; they read `ctx.signal`, which fires on the phase deadline, client disconnect,
 *   drain or shutdown with an `AbortError` reason;
 * - an aborted call rejects with `signal.reason` and leaves no partial durable state.
 */
export type Cancellable = AbortSignal | undefined
