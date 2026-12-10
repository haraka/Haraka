import type { StandardSchemaV1 as Spec } from '@standard-schema/spec'
import type { ConfigSchema } from '@haraka/config/schema'
import type { StandardSchemaIssue, StandardSchemaResult, StandardSchemaV1 } from '@haraka/core'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// core and config use the published spec's types: one definition, so a library's schema is the same type
export const schemaType: Equal<StandardSchemaV1<unknown, number>, Spec<unknown, number>> = true
export const issueType: Equal<StandardSchemaIssue, Spec.Issue> = true
export const resultType: Equal<StandardSchemaResult<number>, Spec.Result<number>> = true
export const configSchema: Equal<ConfigSchema<number>['~standard'], Spec.Props<unknown, number>> = true
