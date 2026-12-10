import type { ImageAttachment, ThreadItem } from "@comet/protocol"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { readdir, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { cometHome } from "../platform/data-files"

export interface BlobRef {
  readonly id: string
  readonly mediaType: ImageAttachment["mediaType"]
  readonly path: string
  readonly bytes: number
}

export type StoredThreadItem =
  | Exclude<ThreadItem, { type: "user" }>
  | (Omit<Extract<ThreadItem, { type: "user" }>, "images"> & { readonly blobs?: readonly BlobRef[] })

export const blobsDir = () => join(cometHome(), "blobs")

const BLOB_ID = /^[a-f0-9]{64}\.(png|jpg|gif|webp)$/

const EXTENSIONS: Record<ImageAttachment["mediaType"], string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

const MAX_CACHED_BLOBS = 64
const MAX_CACHED_BYTES = 2 * 1024 * 1024

/**
 * Content-addressed binary store for attached images under `~/.comet/blobs/`.
 * Keeps large base64 image payloads out of SQLite and window JSON while allowing lossless hydration.
 */
export class BlobStore {
  /** Small LRU cache of base64 payloads keyed by immutable content-addressed blob id. */
  private readonly base64Cache = new Map<string, string>()

  constructor(private readonly dir: () => string = blobsDir) {}

  private cacheSet(id: string, data: string, bytes: number) {
    if (bytes > MAX_CACHED_BYTES) return
    if (this.base64Cache.has(id)) this.base64Cache.delete(id)
    else if (this.base64Cache.size >= MAX_CACHED_BLOBS) {
      const oldest = this.base64Cache.keys().next().value
      if (oldest !== undefined) this.base64Cache.delete(oldest)
    }
    this.base64Cache.set(id, data)
  }

  /** Stores `image` once by SHA-256 content hash and returns its lightweight metadata reference. */
  put(image: ImageAttachment): BlobRef {
    const ext = EXTENSIONS[image.mediaType]
    const bytes = Buffer.from(image.data, "base64")
    const hash = createHash("sha256").update(bytes).digest("hex")
    const id = `${hash}.${ext}`
    const folder = this.dir()
    const path = join(folder, id)
    if (!existsSync(path)) {
      mkdirSync(folder, { recursive: true })
      const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
      try {
        writeFileSync(temporary, bytes)
        renameSync(temporary, path)
      } catch (error) {
        rmSync(temporary, { force: true })
        throw error
      }
    }
    this.cacheSet(id, image.data, bytes.byteLength)
    return { id, mediaType: image.mediaType, path, bytes: bytes.byteLength }
  }

  /** Safe filesystem path for a validated blob id, or `undefined` when malformed. */
  pathOf(id: string): string | undefined {
    return BLOB_ID.test(id) ? join(this.dir(), id) : undefined
  }

  readBytes(ref: BlobRef | string): Uint8Array | undefined {
    const target = this.pathOf(typeof ref === "string" ? ref : ref.id)
    if (!target) return undefined
    try {
      return readFileSync(target)
    } catch {
      return undefined
    }
  }

  readBase64(ref: BlobRef | string): string | undefined {
    const id = typeof ref === "string" ? ref : ref.id
    const target = this.pathOf(id)
    if (!target) return undefined
    const cached = this.base64Cache.get(id)
    if (cached !== undefined) {
      if (existsSync(target)) {
        this.base64Cache.delete(id)
        this.base64Cache.set(id, cached)
        return cached
      }
      this.base64Cache.delete(id)
      return undefined
    }
    try {
      const data = readFileSync(target, "base64")
      const bytes = typeof ref === "string" ? Math.floor((data.length * 3) / 4) : ref.bytes
      this.cacheSet(id, data, bytes)
      return data
    } catch {
      return undefined
    }
  }

  externalize(images: readonly ImageAttachment[]): BlobRef[] {
    return images.map((image) => this.put(image))
  }

  hydrate(refs: readonly BlobRef[]): ImageAttachment[] {
    const images: ImageAttachment[] = []
    for (const ref of refs) {
      const data = this.readBase64(ref)
      if (data !== undefined) images.push({ mediaType: ref.mediaType, data })
    }
    return images
  }

  externalizeItem(item: ThreadItem): { readonly item: StoredThreadItem; readonly blobIds: readonly string[] } {
    if (item.type !== "user" || !item.images?.length) return { item, blobIds: [] }
    const { images, ...rest } = item
    const blobs = this.externalize(images)
    return { item: { ...rest, blobs }, blobIds: blobs.map((blob) => blob.id) }
  }

  /** Returns the blob IDs referenced by a stored item, keeping item-to-blob ownership inside `BlobStore`. */
  storedItemBlobIds(item: StoredThreadItem): readonly string[] {
    if (item.type !== "user" || !("blobs" in item) || !item.blobs?.length) return []
    return item.blobs.map((blob) => blob.id)
  }

  hydrateItem(stored: StoredThreadItem): ThreadItem {
    if (stored.type !== "user" || !("blobs" in stored) || !stored.blobs?.length) {
      if (stored.type === "user" && "blobs" in stored) {
        const { blobs: _, ...rest } = stored
        return rest
      }
      return stored
    }
    const { blobs, ...rest } = stored
    const images = this.hydrate(blobs)
    return images.length ? { ...rest, images } : rest
  }

  /** Deletes unreferenced blob files older than `minAgeMs` so active uploads never race cleanup. */
  async sweep(referencedIds: ReadonlySet<string>, minAgeMs = 60 * 60_000): Promise<number> {
    const folder = this.dir()
    const entries = await readdir(folder).catch(() => [])
    const cutoff = Date.now() - minAgeMs
    let deleted = 0
    for (const name of entries) {
      if (!BLOB_ID.test(name) || referencedIds.has(name)) continue
      const target = join(folder, name)
      const info = await stat(target).catch(() => undefined)
      if (!info || !info.isFile() || info.mtimeMs >= cutoff) continue
      await rm(target, { force: true }).catch(() => undefined)
      this.base64Cache.delete(name)
      deleted++
    }
    return deleted
  }
}
