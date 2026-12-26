import { expect, test } from "bun:test"
import { Receipts } from "./receipts"

function setup() {
  const receipts = new Receipts<{ readonly name: string; readonly told?: (reached: boolean) => void }>(), heard: string[] = []
  return { receipts, heard, message: (name: string) => ({ name, told: (reached: boolean) => void heard.push(`${name} ${reached}`) }) }
}
const sent = () => {}

test("a message is told once its turn settles, and only once", () => {
  const { receipts, heard, message } = setup()
  receipts.deliver("Hi", message("a"), sent)
  receipts.deliver("Ho", message("b"), sent)
  expect(heard).toEqual([])
  receipts.settle()
  expect(heard).toEqual(["a true", "b true"])
  receipts.settle()
  expect(heard).toHaveLength(2)
  expect(receipts.returned("Hi")).toBeUndefined()
})

test("a message that comes back is never told, and is given to its owner once", () => {
  const { receipts, heard, message } = setup(), a = message("a")
  receipts.deliver("Hi", a, sent)
  expect(receipts.returned("Other")).toBeUndefined()
  expect(receipts.returned("Hi")).toBe(a)
  expect(receipts.returned("Hi")).toBeUndefined()
  receipts.deliver("Hi", a, () => void expect(receipts.returned("Hi")).toBe(a))
  receipts.settle()
  expect(heard).toEqual([])
})

test("messages with the same prompt come back oldest first, and the rest are told", () => {
  const { receipts, heard, message } = setup(), [a, b, c] = [message("a"), message("b"), message("c")]
  for (const each of [a, b, c]) receipts.deliver("Hi", each, sent)
  expect(receipts.returned("Hi")).toBe(a)
  expect(receipts.returned("Hi")).toBe(b)
  receipts.settle()
  expect(heard).toEqual(["c true"])
})

test("clear forgets the messages without telling any", () => {
  const { receipts, heard, message } = setup()
  receipts.deliver("Hi", message("a"), sent)
  receipts.clear()
  receipts.settle()
  expect(receipts.returned("Hi")).toBeUndefined()
  expect(heard).toEqual([])
})

test("messages lost with the agent's process are never told, but still come back to their owner", () => {
  const { receipts, heard, message } = setup(), b = message("b")
  receipts.deliver("Hi", message("a"), sent)
  receipts.deliver("Ho", b, sent)
  receipts.lose()
  expect(receipts.returned("Ho")).toBe(b)
  receipts.deliver("Next", message("c"), sent)
  receipts.settle()
  expect(heard).toEqual(["c true"])
})

test("a message that cannot be sent is forgotten, and an earlier one with its prompt is not", () => {
  const { receipts, heard, message } = setup()
  receipts.deliver("Hi", message("a"), sent)
  expect(() => receipts.deliver("Hi", message("b"), () => { throw new Error("broke") })).toThrow("broke")
  receipts.settle()
  expect(heard).toEqual(["a true"])
})

test("a turn that ends while a message goes out does not settle that message", () => {
  const { receipts, heard, message } = setup(), next = message("next")
  receipts.deliver("Hi", message("a"), sent)
  receipts.deliver("Go on", next, () => receipts.settle())
  expect(heard).toEqual(["a true"])
  receipts.settle()
  expect(heard).toEqual(["a true", "next true"])
})

test("a message nobody is told of goes out and is not kept", () => {
  const { receipts } = setup()
  let count = 0
  receipts.deliver("Hi", { name: "a" }, () => void count++)
  expect(count).toBe(1)
  expect(receipts.returned("Hi")).toBeUndefined()
})
