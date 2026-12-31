/**
 * A plugin's `on_error` setting. `on_error=tempfail` (default): a throw, rejection, timeout or invalid return in a
 * decide, provide, transform or check hook becomes a 451 4.3.0 (421 4.3.0 with disconnect at connect, a tagged `NO
 * [UNAVAILABLE]` in IMAP), logged at crit and recorded in decidedBy with reason `error`. `on_error=continue`: for
 * advisory checks; the failure is logged and the chain goes on as if the plugin returned nothing, as v3 did for a
 * synchronous throw. `observe` hooks ignore it: their errors are only logged.
 */
export type OnError = 'tempfail' | 'continue'

export const DEFAULT_ON_ERROR: OnError = 'tempfail'
