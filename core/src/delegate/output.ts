import { z } from "zod"
import { errorMessage } from "../platform/errors"
import { isRecord } from "../platform/text"
import { MAX_SCHEMA_CHARS, SUBMIT_OUTPUT } from "./tools"

/** The data a message to a task asks its run for. */
export interface OutputAsk { readonly schema: string; readonly type: z.ZodType }

const PATTERNS = ["pattern", "patternProperties"]
// The values of these are schemas under names the agent chose, so a name like `pattern` is no keyword there.
const NAMED_SCHEMAS = new Set(["properties", "$defs", "definitions", "dependentSchemas"])
const DATA = new Set(["const", "enum", "default", "examples"])

// A regular expression can take exponential time on the text it reads, which would block the whole core. The walk uses no recursion, since an agent picks the depth.
function usesPattern(schema: Record<string, unknown>): boolean {
  const left: unknown[] = [schema]
  while (left.length) {
    const node = left.pop()
    if (Array.isArray(node)) { for (const each of node) left.push(each); continue }
    if (!isRecord(node)) continue
    if (PATTERNS.some((key) => Object.hasOwn(node, key))) return true
    for (const [key, value] of Object.entries(node)) if (!DATA.has(key)) for (const each of NAMED_SCHEMAS.has(key) && isRecord(value) ? Object.values(value) : [value]) left.push(each)
  }
  return false
}

export function readOutputSchema(value: unknown): OutputAsk | undefined {
  // An agent may send an empty string or null for a field it leaves out.
  if ((value ?? "") === "") return undefined
  if (!isRecord(value)) throw new Error("`outputSchema` must be a JSON Schema object.")
  const schema = JSON.stringify(value)
  if (schema.length > MAX_SCHEMA_CHARS) throw new Error(`\`outputSchema\` takes ${MAX_SCHEMA_CHARS} characters of JSON at most.`)
  if (usesPattern(value)) throw new Error("`outputSchema` cannot use `pattern` or `patternProperties`.")
  try { return { schema, type: z.fromJSONSchema(value) } } catch (error) { throw new Error(`Comet cannot read \`outputSchema\`: ${errorMessage(error)}`) }
}

export const withOutputAsk = (message: string, { schema }: OutputAsk) => `${message}

A program reads the result of this turn, not a person.
When the work is done, call the \`${SUBMIT_OUTPUT.name}\` tool once with \`json\` set to JSON text matching this JSON Schema:
${schema}
If you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.`

export function readOutput(json: string, { type }: OutputAsk): unknown {
  let value: unknown
  try { value = JSON.parse(json) } catch (error) { throw new Error(`\`json\` is not valid JSON: ${errorMessage(error)}`) }
  const read = type.safeParse(value)
  if (!read.success) throw new Error(`The output does not match the JSON Schema:\n${z.prettifyError(read.error)}`)
  return read.data
}
