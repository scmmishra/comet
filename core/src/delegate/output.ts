import { z } from "zod"
import { outputPrompt } from "../engine/handoff"
import { errorMessage } from "../platform/errors"
import { isRecord } from "../platform/text"
import { MAX_SCHEMA_CHARS, SUBMIT_OUTPUT } from "./tools"

/** The data a message to a task asks its run for. */
export interface OutputAsk { readonly schema: string; readonly type: z.ZodType }

const PATTERNS = ["pattern", "patternProperties"]
// The values of these are schemas under names the agent chose, so a name like `pattern` is no keyword there.
const NAMED_SCHEMAS = new Set(["properties", "$defs", "definitions", "dependentSchemas"])
const DATA = new Set(["const", "enum", "examples"])
const COMBINED = ["anyOf", "oneOf", "allOf"]
// zod takes only `{}` as a `not`, which needs no `type`.
const VALUE_SCHEMAS = new Set(["properties", "$defs", "definitions", "items", "prefixItems", "additionalItems", "additionalProperties", "propertyNames", "contains", ...COMBINED])
const RULES = [
  "type", "enum", "const", "not", ...COMBINED, "properties", "required", "additionalProperties", "propertyNames", "minProperties", "maxProperties",
  "items", "prefixItems", "additionalItems", "minItems", "maxItems", "uniqueItems", "contains", "minContains", "maxContains",
  "minLength", "maxLength", "format", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
]
// zod skips a keyword it does not know and says nothing, so any that is not here, or named `x-`, is refused.
const READ = new Set([
  ...RULES, "$ref", "$defs", "definitions",
  "$schema", "$id", "id", "$anchor", "$comment", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "contentEncoding", "contentMediaType",
])
const PROBLEMS_NAMED = 10

const isNote = (key: string) => key.startsWith("x-")
const ticked = (names: readonly unknown[]) => names.map((name) => `\`${name}\``).join(", ")
/** What to change in a schema that zod would take, but not hold a value to in full. Follows the kinds of schema that zod's `fromJSONSchema` tells apart. */
function looseness(node: Record<string, unknown>, path: string): string | undefined {
  const { type, required, properties } = node, rules = RULES.filter((key) => node[key] !== undefined), unread = Object.keys(node).filter((key) => !READ.has(key) && !isNote(key))
  if (unread.length) return `\`${path}\` has ${ticked(unread)}, which Comet cannot check. Say it with other keywords, or leave it out.`
  if (required !== undefined && !Array.isArray(required)) return `\`required\` in \`${path}\` must be a list of names, in the schema of the object that holds the fields.`
  // Beside a `$ref`, zod reads no other rule.
  if (node.$ref) return rules.length ? `\`${path}\` has ${ticked(rules)} beside \`$ref\`, and only the \`$ref\` would count. Put the \`$ref\` in an \`allOf\` there, and give it a \`type\`.` : undefined
  // Without a type or listed values, zod reads one list of schemas or a `not`, and no rule beside it.
  if (!type && !rules.includes("enum") && !rules.includes("const")) {
    const [rule, ...others] = rules, list = rule !== undefined && COMBINED.includes(rule) ? node[rule] : undefined
    if (others.length || (rule !== "not" && !(Array.isArray(list) && list.length))) return `\`${path}\` has no \`type\`. Add one.`
  }
  const undescribed = [type].flat().includes("object") ? (required ?? []).filter((name) => !isRecord(properties) || !Object.hasOwn(properties, name)) : []
  return undescribed.length ? `\`${path}\` requires ${ticked(undescribed)}, but its \`properties\` do not describe ${undescribed.length > 1 ? "them" : "it"}. Describe each there.` : undefined
}

/** Refuses a schema that is unsafe or loose, and takes out each `default`. The walk uses no recursion, since an agent picks the depth. */
function checkSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const left = [{ node: schema as unknown, path: "#", value: true }], problems: string[] = []
  for (const { node, path, value } of left) {
    if (Array.isArray(node)) { node.forEach((each, i) => left.push({ node: each, path: `${path}/${i}`, value })); continue }
    if (!isRecord(node)) continue
    // A regular expression can take exponential time on the text it reads, which would block the whole core.
    if (PATTERNS.some((key) => Object.hasOwn(node, key))) throw new Error("`outputSchema` cannot use `pattern` or `patternProperties`.")
    // zod fills a missing field from it, which would hide that the task left the field out.
    delete node.default
    const problem = value && looseness(node, path)
    if (problem) problems.push(problem)
    for (const [key, held] of Object.entries(node)) {
      if (DATA.has(key) || isNote(key)) continue
      // As zod reads it, since a name is always a string.
      if (key === "propertyNames" && isRecord(held) && !held.$ref) held.type ??= "string"
      const under = { path: `${path}/${key}`, value: value && VALUE_SCHEMAS.has(key) }
      if (NAMED_SCHEMAS.has(key) && isRecord(held)) for (const [name, each] of Object.entries(held)) left.push({ ...under, node: each, path: `${under.path}/${name}` })
      else left.push({ ...under, node: held })
    }
  }
  if (problems.length) throw new Error(`\`outputSchema\` would let wrong data through. Change this, and use \`true\` as the schema of a field that takes any value:\n${problems.slice(0, PROBLEMS_NAMED).map((problem) => `- ${problem}`).join("\n")}`)
  return schema
}

export function readOutputSchema(value: unknown): OutputAsk | undefined {
  // An agent may send an empty string or null for a field it leaves out.
  if ((value ?? "") === "") return undefined
  if (!isRecord(value)) throw new Error("`outputSchema` must be a JSON Schema object.")
  const schema = JSON.stringify(value)
  if (schema.length > MAX_SCHEMA_CHARS) throw new Error(`\`outputSchema\` takes ${MAX_SCHEMA_CHARS} characters of JSON at most.`)
  const checked = checkSchema(JSON.parse(schema))
  try { return { schema, type: z.fromJSONSchema(checked) } } catch (error) { throw new Error(`Comet cannot read \`outputSchema\`: ${errorMessage(error)}`) }
}

export const withOutputAsk = (message: string, { schema }: OutputAsk) => outputPrompt(message, `A program reads the result of this turn, not a person.
When the work is done, call the \`${SUBMIT_OUTPUT.name}\` tool once with \`json\` set to JSON text matching this JSON Schema:
${schema}
If you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.`)

export function readOutput(json: string, { type }: OutputAsk): unknown {
  let value: unknown
  try { value = JSON.parse(json) } catch (error) { throw new Error(`\`json\` is not valid JSON: ${errorMessage(error)}`) }
  const read = type.safeParse(value)
  if (!read.success) throw new Error(`The output does not match the JSON Schema:\n${z.prettifyError(read.error)}`)
  return read.data
}
