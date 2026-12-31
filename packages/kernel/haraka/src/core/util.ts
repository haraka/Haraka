/** A value, or a promise of it. */
export type MaybePromise<T> = T | Promise<T>

/** A JSON string, number, boolean or null. */
export type JsonPrimitive = string | number | boolean | null
/** Any JSON value. */
export type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue }
