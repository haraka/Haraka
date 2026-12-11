import type { StandardSchemaV1 } from '@standard-schema/spec'

/**
 * The Standard Schema v1 types from the spec's own package (standardschema.dev, MIT), so valibot, zod, arktype and
 * `@haraka/config/schema`'s DSL meet one definition. The spec groups its types in a namespace; v4 code avoids
 * namespaces, so the members are also exported under flat names.
 */
export type { StandardSchemaV1 }
export type StandardSchemaProps<Input = unknown, Output = Input> = StandardSchemaV1.Props<Input, Output>
export type StandardSchemaResult<Output> = StandardSchemaV1.Result<Output>
export type StandardSchemaIssue = StandardSchemaV1.Issue
export type InferInput<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>
export type InferOutput<S extends StandardSchemaV1> = StandardSchemaV1.InferOutput<S>
