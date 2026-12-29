import { expect, test } from "bun:test"
import type { ImageAttachment, ThreadItem } from "@comet/protocol"
import { existsSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { useTempHome } from "../test-support"
import { BlobStore, blobsDir } from "./blobs"

useTempHome()

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]).toString("base64")
const WEBP_BASE64 = Buffer.from([82, 73, 70, 70, 12, 0, 0, 0, 87, 69, 66, 80]).toString("base64")

test("stores attachments by content hash, deduplicates identical payloads, and rejects traversal ids", () => {
  const store = new BlobStore()
  const image: ImageAttachment = { mediaType: "image/png", data: PNG_BASE64 }
  const first = store.put(image)
  const second = store.put(image)

  expect(first).toEqual(second)
  expect(first.id).toMatch(/^[a-f0-9]{64}\.png$/)
  expect(first.path).toBe(join(blobsDir(), first.id))
  expect(first.bytes).toBe(12)
  expect(existsSync(first.path)).toBe(true)
  expect(readdirSync(blobsDir())).toEqual([first.id])

  expect(store.readBase64(first)).toBe(PNG_BASE64)
  expect(store.readBase64(first.id)).toBe(PNG_BASE64)
  expect(store.pathOf("../escape.png")).toBeUndefined()
  expect(store.pathOf("not-a-sha.png")).toBeUndefined()
  expect(store.readBytes("../escape.png")).toBeUndefined()
})

test("externalizes and hydrates user items while gracefully skipping missing blobs", () => {
  const store = new BlobStore()
  const png: ImageAttachment = { mediaType: "image/png", data: PNG_BASE64 }
  const webp: ImageAttachment = { mediaType: "image/webp", data: WEBP_BASE64 }
  const userItem: ThreadItem = { type: "user", id: "u1", text: "Check screenshots", images: [png, webp], at: 1000 }

  const { item: stored, blobIds } = store.externalizeItem(userItem)
  expect(blobIds).toHaveLength(2)
  expect("images" in stored).toBe(false)
  if (stored.type !== "user" || !("blobs" in stored)) throw new Error("Expected externalized user blobs")
  expect(stored.blobs).toHaveLength(2)
  expect(JSON.stringify(stored)).not.toContain(PNG_BASE64)

  expect(store.hydrateItem(stored)).toEqual(userItem)

  rmSync(stored.blobs![0]!.path)
  expect(store.hydrateItem(stored)).toEqual({ type: "user", id: "u1", text: "Check screenshots", images: [webp], at: 1000 })

  const textItem: ThreadItem = { type: "text", id: "t1", text: "Done", done: true }
  expect(store.externalizeItem(textItem)).toEqual({ item: textItem, blobIds: [] })
  expect(store.hydrateItem(textItem)).toEqual(textItem)
})

test("sweeps only unreferenced blobs older than the cutoff and leaves non-blob files alone", async () => {
  const store = new BlobStore()
  const kept = store.put({ mediaType: "image/png", data: PNG_BASE64 })
  const stale = store.put({ mediaType: "image/webp", data: WEBP_BASE64 })
  const freshData = Buffer.from([1, 2, 3, 4, 5, 6]).toString("base64")
  const fresh = store.put({ mediaType: "image/jpeg", data: freshData })

  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60_000)
  utimesSync(stale.path, twoHoursAgo, twoHoursAgo)
  utimesSync(kept.path, twoHoursAgo, twoHoursAgo)

  const noteFile = join(blobsDir(), "README.txt")
  writeFileSync(noteFile, "keep me")
  utimesSync(noteFile, twoHoursAgo, twoHoursAgo)

  const deleted = await store.sweep(new Set([kept.id]), Date.now() - 60 * 60_000)
  expect(deleted).toBe(1)
  expect(existsSync(stale.path)).toBe(false)
  expect(existsSync(kept.path)).toBe(true)
  expect(existsSync(fresh.path)).toBe(true)
  expect(existsSync(noteFile)).toBe(true)
})

test("a blob saved again gets a new date, so a sweep that began before leaves it alone", async () => {
  const store = new BlobStore(), image: ImageAttachment = { mediaType: "image/png", data: PNG_BASE64 }
  const { path } = store.put(image), cutoff = Date.now() - 60 * 60_000
  utimesSync(path, new Date(0), new Date(0))
  store.put(image)
  expect(await store.sweep(new Set(), cutoff)).toBe(0)
  expect(existsSync(path)).toBe(true)
})
