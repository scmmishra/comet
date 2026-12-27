import { expect, test } from "bun:test"
import { readOutput, readOutputSchema } from "../../src/delegate/output"
import { createRng, type Rng } from "./prng"

type Schema = boolean | { readonly [key: string]: any }
const TYPES = ["string", "integer", "boolean", "null", "array", "object"]
const NAMES = ["a", "b", "default", "required"]
// Rules that zod skips without an error, in this version or a later one.
const SKIPPED = [{ dependencies: { a: ["b"] } }, { $dynamicRef: "#/$defs/d" }, { $recursiveRef: "#/$defs/d" }, { laterRule: "a" }]

function schema(rng: Rng, depth: number): Schema {
  const sub = () => schema(rng, depth - 1), kind = depth ? rng.int(0, 13) : rng.int(0, 5)
  if (kind === 0) return rng.pick([true, {}, { description: "x" }, { minLength: 1 }])
  if (kind === 1) return { enum: ["a", 1] }
  if (kind === 2) return { $ref: "#/$defs/d", ...(rng.bool(0.1) ? rng.pick([{ type: "object" }, { enum: ["a"] }, { minLength: 2 }]) : {}) }
  if (kind <= 5) return { type: rng.pick(TYPES), ...(rng.bool(0.2) ? { default: "a" } : {}), ...(rng.bool(0.05) ? { required: true } : {}) }
  if (kind === 6) return { type: "array", items: sub() }
  if (kind === 7) return { [rng.pick(["anyOf", "allOf"])]: [sub(), sub()], ...(rng.bool(0.4) ? rng.pick([{ required: ["a"] }, { minLength: 2 }, { items: { type: "null" } }, { allOf: [] }, { not: {} }, { type: rng.pick(TYPES) }]) : {}) }
  return object(rng, sub)
}
function object(rng: Rng, sub: () => Schema): Schema {
  const names = NAMES.filter(() => rng.bool())
  return {
    ...(rng.bool(0.95) ? { type: rng.bool(0.1) ? ["object", "null"] : "object" } : {}),
    properties: Object.fromEntries(names.map((name) => [name, sub()])),
    required: rng.bool(0.1) ? [rng.pick(NAMES)] : names.filter(() => rng.bool()),
    ...(rng.bool(0.1) ? { additionalProperties: sub() } : {}),
    ...(rng.bool(0.1) ? { propertyNames: { ...rng.pick([{ maxLength: 1 }, { enum: ["a", "b"] }, { anyOf: [{ maxLength: 1 }, { type: "string", minLength: 8 }] }]), ...(rng.bool(0.2) ? rng.pick(SKIPPED) : {}) } } : {}),
    ...(rng.bool(0.05) ? rng.pick(SKIPPED) : {}),
  }
}

const typeOf = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? "integer" : typeof value)
// What the JSON Schema standard says of the keywords above.
function matches(at: Schema, value: any, defs: Record<string, Schema>): boolean {
  if (typeof at === "boolean") return at
  const all = (of: Schema) => matches(of, value, defs), type = typeOf(value)
  return (at.type === undefined || [at.type].flat().includes(type)) && (!at.enum || at.enum.includes(value)) && !at.not && (typeof value !== "string" || (value.length >= (at.minLength ?? 0) && value.length <= (at.maxLength ?? Infinity))) && [at.$ref, at.$dynamicRef, at.$recursiveRef].every((ref) => !ref || matches(defs.d!, value, defs))
    && (!at.anyOf || at.anyOf.some(all)) && (!at.allOf || at.allOf.every(all))
    && (type !== "array" || !at.items || value.every((each: unknown) => matches(at.items, each, defs)))
    && (type !== "object" || !at.dependencies || !Object.hasOwn(value, "a") || Object.hasOwn(value, "b")) && (type !== "object" || at.laterRule === undefined || Object.hasOwn(value, at.laterRule))
    && (type !== "object" || !at.propertyNames || Object.keys(value).every((name) => matches(at.propertyNames, name, defs)))
    && (type !== "object" || (Array.isArray(at.required) ? at.required : []).every((name: string) => Object.hasOwn(value, name)))
    && (type !== "object" || Object.entries(value).every(([name, each]) => matches((Object.hasOwn(at.properties ?? {}, name) ? at.properties[name] : at.additionalProperties) ?? true, each, defs)))
}
// Mostly what the schema asks for, with a field left out or a type changed now and then.
function value(rng: Rng, at: Schema, defs: Record<string, Schema>, depth = 6): unknown {
  const type = typeof at === "object" && !rng.bool(0.05) ? rng.pick([at.type ?? "null"].flat()) : rng.pick(TYPES), of = typeof at === "object" ? at : {}
  const sub = (next: Schema) => value(rng, next, defs, depth - 1)
  if (!depth) return null
  if (of.enum) return rng.pick([...of.enum, "b"])
  if (of.$ref) return sub(defs.d!)
  if (of.anyOf ?? of.allOf) return sub(rng.pick(of.anyOf ?? of.allOf))
  if (type === "array") return Array.from({ length: rng.int(0, 2) }, () => sub(of.items ?? true))
  if (type === "object") return Object.fromEntries(Object.entries(of.properties ?? {}).filter(() => !rng.bool(0.1)).map(([name, next]) => [name, sub(next as Schema)]))
  return { string: "a", integer: 1, boolean: true, null: null }[type as string]
}

test("property: a schema is refused with the path to change, or takes only data that matches it", () => {
  const seen = { refused: 0, taken: 0, rejected: 0 }
  for (let seed = 1; seed <= 6_000; seed++) {
    const rng = createRng(seed), defs = { d: schema(rng, 1) }, root = { ...(object(rng, () => schema(rng, 2)) as object), $defs: defs }
    if (JSON.stringify(defs).includes("$ref")) continue
    let ask
    try { ask = readOutputSchema(root)! } catch (error) {
      seen.refused++
      expect({ seed, said: (error as Error).message }).toEqual({ seed, said: expect.stringMatching(/`#[^`]*`/) })
      continue
    }
    for (let i = 0; i < 12; i++) {
      const data = value(rng, root, defs), json = JSON.stringify(data)
      let read
      try { read = readOutput(json, ask) } catch { seen.rejected++; continue }
      seen.taken++
      expect({ seed, schema: root, json, matches: matches(root, data, defs) }).toEqual({ seed, schema: root, json, matches: true })
      expect(read).toEqual(data)
    }
  }
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(500)
})
