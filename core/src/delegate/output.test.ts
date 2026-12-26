import { expect, test } from "bun:test"
import { readOutput, readOutputSchema } from "./output"

const REFUSED = "`outputSchema` cannot use `pattern` or `patternProperties`."
const TEXT = { type: "string" }, SLOW = { type: "string", pattern: "^(a+)+$" }

test("refuses a pattern wherever a schema can hold one", () => {
  const holders: Record<string, (schema: object) => object> = {
    root: (schema) => schema,
    properties: (schema) => ({ type: "object", properties: { name: schema } }),
    "a property named properties": (schema) => ({ type: "object", properties: { properties: schema } }),
    "a property named default": (schema) => ({ type: "object", properties: { default: schema } }),
    items: (schema) => ({ type: "array", items: schema }),
    "items as a list": (schema) => ({ type: "array", items: [TEXT, schema] }),
    prefixItems: (schema) => ({ type: "array", prefixItems: [TEXT, schema] }),
    deep: (schema) => ({ type: "array", items: { type: "object", properties: { a: { anyOf: [TEXT, schema] } } } }),
    ...Object.fromEntries(["anyOf", "oneOf", "allOf"].map((key) => [key, (schema: object) => ({ [key]: [TEXT, schema] })])),
    ...Object.fromEntries(["additionalProperties", "additionalItems", "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else"].map((key) => [key, (schema: object) => ({ type: "object", [key]: schema })])),
    ...Object.fromEntries(["$defs", "definitions", "dependentSchemas"].map((key) => [key, (schema: object) => ({ type: "object", [key]: { pattern: schema } })])),
  }
  for (const [where, hold] of Object.entries(holders)) for (const schema of [SLOW, { type: "object", patternProperties: { "^(a+)+$": TEXT } }])
    expect(() => { readOutputSchema(hold(schema)); throw new Error(`took it in ${where}`) }).toThrow(REFUSED)
})

test("takes properties and data that are only named like a pattern", () => {
  const schema = {
    type: "object", required: ["pattern"], additionalProperties: false,
    properties: { pattern: { type: "string" }, patternProperties: { type: "integer" } },
  }
  const ask = readOutputSchema(schema)!
  expect(readOutput('{"pattern":"^a","patternProperties":1}', ask)).toEqual({ pattern: "^a", patternProperties: 1 })
  expect(() => readOutput('{"patternProperties":1}', ask)).toThrow("does not match")
  for (const data of [{ default: { pattern: "a" } }, { examples: [{ pattern: "a" }] }, { $defs: { pattern: { type: "string" } } }]) expect(readOutputSchema({ type: "object", ...data })).toBeDefined()
})

test("finds a pattern in the deepest schema the size limit allows", () => {
  let schema: object = SLOW
  for (let depth = 0; depth < 3_900; depth++) schema = { not: schema }
  expect(() => readOutputSchema(schema)).toThrow(REFUSED)
})
