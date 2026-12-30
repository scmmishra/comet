import type { ImageAttachment, ThreadItem } from "@comet/protocol"
import QuickLRU from "quick-lru"
import { existsSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { join } from "node:path"
import { setImmediate } from "node:timers/promises"
import { cometHome, writeFileAtomic } from "../platform/data-files"

export interface BlobRef { readonly id: string; readonly mediaType: ImageAttachment["mediaType"]; readonly path: string; readonly bytes: number }
export type StoredThreadItem = Exclude<ThreadItem, { type: "user" }> | (Omit<Extract<ThreadItem, { type: "user" }>, "images"> & { readonly blobs?: readonly BlobRef[] })

export const blobsDir = () => join(cometHome(), "blobs")
const BLOB_ID = /^[a-f0-9]{64}\.(png|jpg|gif|webp)$/
const EXTENSIONS: Record<ImageAttachment["mediaType"], string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }
const MAX_CACHED_BYTES = 2 * 1024 * 1024

export class BlobStore {
  private readonly base64Cache = new QuickLRU<string, string>({ maxSize: 64 })

  constructor(private readonly dir: () => string = blobsDir) {}

  put(image: ImageAttachment): BlobRef {
    const bytes = Buffer.from(image.data, "base64")
    const id = `${Bun.CryptoHasher.hash("sha256", bytes, "hex")}.${EXTENSIONS[image.mediaType]}`
    const path = join(this.dir(), id)
    // The new date keeps the file from a sweep that runs now and has not seen this reference.
    const now = new Date()
    try { utimesSync(path, now, now) } catch { writeFileAtomic(path, bytes) }
    if (bytes.byteLength <= MAX_CACHED_BYTES) this.base64Cache.set(id, image.data)
    return { id, mediaType: image.mediaType, path, bytes: bytes.byteLength }
  }

  pathOf(id: string): string | undefined { return BLOB_ID.test(id) ? join(this.dir(), id) : undefined }

  readBytes(ref: BlobRef | string): Uint8Array | undefined {
    const target = this.pathOf(typeof ref === "string" ? ref : ref.id)
    if (!target) return undefined
    try { return readFileSync(target) } catch { return undefined }
  }

  readBase64(ref: BlobRef | string): string | undefined {
    const id = typeof ref === "string" ? ref : ref.id, target = this.pathOf(id)
    if (!target) return undefined
    const cached = this.base64Cache.get(id)
    if (cached !== undefined) {
      if (existsSync(target)) return cached
      this.base64Cache.delete(id)
      return undefined
    }
    try {
      const data = readFileSync(target, "base64")
      const bytes = typeof ref === "string" ? Math.floor((data.length * 3) / 4) : ref.bytes
      if (bytes <= MAX_CACHED_BYTES) this.base64Cache.set(id, data)
      return data
    } catch {
      return undefined
    }
  }

  externalize = (images: readonly ImageAttachment[]): BlobRef[] => images.map((image) => this.put(image))
  hydrate = (refs: readonly BlobRef[]): ImageAttachment[] => refs.flatMap((ref) => { const data = this.readBase64(ref); return data !== undefined ? [{ mediaType: ref.mediaType, data }] : [] })

  externalizeItem(item: ThreadItem): { readonly item: StoredThreadItem; readonly blobIds: readonly string[] } {
    if (item.type !== "user" || !item.images?.length) return { item, blobIds: [] }
    const { images, ...rest } = item, blobs = this.externalize(images)
    return { item: { ...rest, blobs }, blobIds: blobs.map((b) => b.id) }
  }

  storedItemBlobIds(item: StoredThreadItem): readonly string[] {
    return item.type === "user" && "blobs" in item && item.blobs?.length ? item.blobs.map((b) => b.id) : []
  }

  hydrateItem(stored: StoredThreadItem): ThreadItem {
    if (stored.type !== "user" || !("blobs" in stored)) return stored
    const { blobs, ...rest } = stored
    const images = blobs?.length ? this.hydrate(blobs) : []
    return images.length ? { ...rest, images } : rest
  }

  async sweep(referencedIds: ReadonlySet<string>, cutoff: number): Promise<number> {
    const folder = this.dir()
    let deleted = 0
    for (const name of await readdir(folder).catch(() => [])) {
      if (!BLOB_ID.test(name) || referencedIds.has(name)) continue
      const target = join(folder, name)
      try {
        // Skip files newer than the cutoff, so active uploads never race cleanup. `put` in this process could renew the file between the check and the removal, so there is no await there. Another Comet on the same folder still could, in the microseconds between the two.
        const info = statSync(target)
        if (!info.isFile() || info.mtimeMs >= cutoff) continue
        rmSync(target)
      } catch { continue }
      this.base64Cache.delete(name)
      deleted++
      await setImmediate()
    }
    return deleted
  }
}
