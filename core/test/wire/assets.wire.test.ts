import { afterEach, describe, expect, test } from "bun:test"
import type { CoreMessage } from "@comet/protocol"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { startWireWorld, type WireTestWorld } from "./harness"

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")
type Asset = Extract<CoreMessage, { type: "asset" }>
type File = Extract<CoreMessage, { type: "file" }>

let world: WireTestWorld | undefined

afterEach(async () => {
  await world?.stop()
  world = undefined
})

async function assetWorld() {
  world = await startWireWorld({ "README.md": "# Comet\n", "logo.svg": "<svg/>", "src/app.ts": "export {}\n" })
  writeFileSync(join(world.repoDir, "shot.png"), PNG)
  writeFileSync(join(world.repoDir, "..", "secret.png"), PNG)
  writeFileSync(join(world.home, "pic.png"), PNG)
  return { world, client: await world.connect() }
}

describe("wire: assets", () => {
  test("the project icon HTTP side channel is gone", async () => {
    world = await startWireWorld({ "README.md": "# Comet\n", "logo.svg": "<svg/>" })
    const response = await fetch(`http://localhost/project-icon?dir=${encodeURIComponent(world.repoDir)}&path=logo.svg`, { unix: world.socket })
    expect(response.status).toBe(426)
  })

  test("asset.get sends a project icon and refuses traversal and non-images", async () => {
    const { world, client } = await assetWorld()
    const icon = (path: string) => client.request<Asset>({ type: "asset.get", key: `icon:${path}`, kind: "project-icon", project: world.repoDir, path })
    expect(await icon("logo.svg")).toMatchObject({ type: "asset", key: "icon:logo.svg", mediaType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") })
    expect(await icon("../secret.png")).toMatchObject({ type: "asset", key: "icon:../secret.png", missing: true })
    expect(await icon("src/app.ts")).toMatchObject({ type: "asset", key: "icon:src/app.ts", missing: true })
    expect((await icon("../secret.png")).data).toBeUndefined()
  })

  // Only macOS has the tool that draws an SVG.
  test.skipIf(process.platform !== "darwin")("asset.get sends an SVG as a PNG to a client that cannot draw one", async () => {
    const { world, client } = await assetWorld()
    writeFileSync(join(world.repoDir, "mark.svg"), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="red"/></svg>')
    const icon = (path: string, raster?: boolean) => client.request<Asset>({ type: "asset.get", key: path, kind: "project-icon", project: world.repoDir, path, ...(raster ? { raster } : {}) })
    const drawn = await icon("mark.svg", true)
    expect([drawn.mediaType, Buffer.from(drawn.data!, "base64").subarray(1, 4).toString()]).toEqual(["image/png", "PNG"])
    expect((await icon("mark.svg")).mediaType).toBe("image/svg+xml")
    // An SVG that cannot be drawn goes as it is, and the client shows what stands in for it.
    expect(await icon("logo.svg", true)).toMatchObject({ mediaType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") })
  })

  test("asset.get sends an image file by absolute, project and home path", async () => {
    const { world, client } = await assetWorld()
    const image = (path: string, project?: string) => client.request<Asset>({ type: "asset.get", key: `image:${path}`, kind: "image", path, ...(project ? { project } : {}) })
    const png = { type: "asset", mediaType: "image/png", data: PNG.toString("base64") }
    expect(await image(join(world.repoDir, "shot.png"))).toMatchObject({ ...png, key: `image:${join(world.repoDir, "shot.png")}` })
    expect(await image("shot.png", world.repoDir)).toMatchObject({ ...png, key: "image:shot.png" })
    expect(await image("~/pic.png")).toMatchObject({ ...png, key: "image:~/pic.png" })
    expect(await image(join(world.repoDir, "src/app.ts"))).toMatchObject({ missing: true })
    expect(await image(join(world.repoDir, "gone.png"))).toMatchObject({ missing: true })
  })

  test("file.read sends a PNG inline with its media type and stamp", async () => {
    const { world, client } = await assetWorld()
    const reply = await client.request<File>({ type: "file.read", project: world.repoDir, path: "shot.png" })
    expect(reply.file).toMatchObject({ image: true, mediaType: "image/png", data: PNG.toString("base64") })
    expect(reply.file.stamp).toMatch(/^\d+:[\d.]+:\d+$/)
  })
})
