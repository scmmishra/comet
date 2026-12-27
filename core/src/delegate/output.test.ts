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

const refusal = (schema: object) => { try { readOutputSchema(schema); return undefined } catch (error) { return (error as Error).message } }
const NEEDS_TYPE = (path: string) => `\`${path}\` has no \`type\`.`

test("refuses a schema that says nothing of its value, and names where it is", () => {
  const loose = { description: "How many." }
  const places: [string, object][] = [
    ["#", loose],
    ["#", { properties: { a: TEXT }, required: ["a"] }],
    ["#", { anyOf: [{ type: "object" }], required: ["a"] }],
    // Without a type, only the last of the two counts.
    ["#", { anyOf: [TEXT], allOf: [TEXT] }],
    ["#", { allOf: [] }],
    ["#", { anyOf: [TEXT], allOf: [] }],
    ["#", { anyOf: [TEXT], not: {} }],
    ["#/properties/tags", { type: "object", properties: { tags: { anyOf: [{ type: "array" }], items: TEXT } } }],
    ["#/properties/count", { type: "object", properties: { count: loose } }],
    ["#/properties/default", { type: "object", properties: { default: loose } }],
    ["#/items", { type: "array", items: loose }],
    ["#/items/1", { type: "array", items: [TEXT, loose] }],
    ["#/prefixItems/0", { type: "array", prefixItems: [loose] }],
    ["#/additionalProperties", { type: "object", additionalProperties: {} }],
    ["#/anyOf/1", { anyOf: [TEXT, loose] }],
    ["#/$defs/count", { $ref: "#/$defs/count", $defs: { count: loose } }],
    ["#/properties/list/items/properties/a", { type: "object", properties: { list: { type: "array", items: { type: "object", properties: { a: loose } } } } }],
  ]
  for (const [path, schema] of places) expect({ schema, said: refusal(schema) }).toEqual({ schema, said: expect.stringContaining(NEEDS_TYPE(path)) })
  expect(refusal({ type: "object", properties: { a: loose, b: loose } })).toContain(`${NEEDS_TYPE("#/properties/a")} Add one.\n- ${NEEDS_TYPE("#/properties/b")}`)
})

test("refuses a required field that no property describes, or a list of them that is not read", () => {
  expect(refusal({ type: "object", properties: { a: TEXT }, required: ["a", "b", "c"] })).toContain("`#` requires `b`, `c`, but its `properties` do not describe them.")
  expect(refusal({ type: "array", items: { type: ["object", "null"], required: ["toString"] } })).toContain("`#/items` requires `toString`, but its `properties` do not describe it.")
  expect(refusal({ type: "object", properties: { a: { type: "string", required: true } } })).toContain("`required` in `#/properties/a` must be a list of names")
  expect(refusal({ type: "object", properties: { a: TEXT }, required: ["a"], $ref: "#/$defs/b", $defs: { b: { type: "object" } } })).toContain("`#` has `type`, `properties`, `required` beside `$ref`")
  expect(refusal({ $ref: "#/$defs/b", enum: ["a"], description: "One of them.", $defs: { b: TEXT } })).toContain("`#` has `enum` beside `$ref`")
})

test("takes a schema without a type that still says what its value is", () => {
  for (const [schema, good, bad] of [
    [{ enum: ["a", 1] }, '"a"', '"b"'],
    [{ const: "a" }, '"a"', '"b"'],
    [{ anyOf: [TEXT, { type: "null" }] }, "null", "1"],
    [{ oneOf: [TEXT, { type: "null" }] }, "null", "1"],
    [{ allOf: [TEXT, { type: "string", minLength: 2 }] }, '"ab"', '"a"'],
    [{ $ref: "#/$defs/name", $defs: { name: TEXT } }, '"a"', "1"],
    [{ type: "object", properties: { any: true }, required: ["any"], "x-unit": { note: "no schema" }, propertyNames: { maxLength: 3 } }, '{"any":[1]}', "{}"],
    [{ type: "object", properties: { never: { not: {} } } }, "{}", '{"never":1}'],
  ] as const) {
    const ask = readOutputSchema(schema)!
    expect(readOutput(good, ask)).toEqual(JSON.parse(good))
    expect(() => readOutput(bad, ask)).toThrow("does not match")
  }
})

test("does not fill in a field the task left out", () => {
  const schema = { type: "object", required: ["count"], properties: { count: { type: "integer", default: 0 }, note: { anyOf: [{ type: "string", default: "none" }] } } }, ask = readOutputSchema(schema)!
  expect(ask.schema).toBe(JSON.stringify(schema))
  expect(() => readOutput("{}", ask)).toThrow("does not match")
  expect(readOutput('{"count":1}', ask)).toEqual({ count: 1 })
})
