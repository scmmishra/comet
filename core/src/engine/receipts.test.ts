import { expect, test } from "bun:test"
import { Receipts } from "./receipts"

test("a message is told once it goes out, and untold if it comes back or cannot be sent", () => {
  const receipts = new Receipts<{ told: (reached: boolean) => void }>(), heard: boolean[] = []
  const message = { told: (reached: boolean) => void heard.push(reached) }
  receipts.deliver("Hi", message, () => {})
  expect(receipts.returned("Other")).toBeUndefined()
  expect(heard).toEqual([true])
  expect(receipts.returned("Hi")).toBe(message)
  expect(receipts.returned("Hi")).toBeUndefined()
  expect(heard).toEqual([true, false])
  receipts.deliver("Hi", message, () => void receipts.returned("Hi"))
  expect(heard).toEqual([true, false, true, false])
  expect(() => receipts.deliver("Hi", message, () => { throw new Error("broke") })).toThrow("broke")
  expect(heard).toEqual([true, false, true, false, true, false])
})
