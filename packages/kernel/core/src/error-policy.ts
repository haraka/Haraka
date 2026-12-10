/**
 * Per-plugin setting (00 §9.1, decided):
 * - `tempfail` (default): a throw, rejection, timeout or invalid return in a decide/provide/transform/check hook becomes
 *   DENYSOFT: 451 4.3.0 in most phases, 421 4.3.0 at connect (with disconnect), a tagged `NO [UNAVAILABLE]` in IMAP.
 *   Logged at crit, counted in `haraka_plugin_errors_total`, recorded in decidedBy with reason `error`.
 * - `continue`: for advisory checks; the failure is logged and counted, and the chain continues as if the plugin
 *   returned nothing. Restores v3's sync-throw behaviour for a legacy plugin.
 * `observe` hooks ignore this setting: their errors are only logged.
 */
export type OnError = 'tempfail' | 'continue'

export const DEFAULT_ON_ERROR: OnError = 'tempfail'
