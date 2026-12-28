import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { execOutput } from "./environment"

const SIZE = 256

/** An SVG as a PNG, drawn by macOS's sips. An SVG it cannot draw goes as it is, as does every other image. */
export async function rasterized(asset: { readonly mediaType: string; readonly data: string }): Promise<{ readonly mediaType: string; readonly data: string }> {
  if (asset.mediaType !== "image/svg+xml") return asset
  const dir = await mkdtemp(join(tmpdir(), "comet-svg-")), from = join(dir, "in.svg"), to = join(dir, "out.png")
  try {
    await writeFile(from, Buffer.from(asset.data, "base64"))
    const { code } = await execOutput(["/usr/bin/sips", "-s", "format", "png", "-Z", String(SIZE), from, "--out", to], { timeout: 10_000 })
    return code === 0 ? { mediaType: "image/png", data: (await readFile(to)).toString("base64") } : asset
  } catch { return asset } finally { await rm(dir, { recursive: true, force: true }) }
}
