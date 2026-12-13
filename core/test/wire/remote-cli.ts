import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { dirname, join } from "node:path"
import type { ReferenceWireClient } from "./client"
import { connectRemote, pairRemote, parsePairingUri, type RemoteKeypair } from "./remote-client"

interface SavedCredentials {
  readonly urls: readonly string[]
  readonly deviceId: string
  readonly deviceName: string
  readonly keypair: RemoteKeypair
}

const DEFAULT_KEYFILE = join(homedir(), ".comet", "remote-test-client.json")

function flag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  return idx >= 0 ? args[idx + 1] : undefined
}

function saveCredentials(path: string, creds: SavedCredentials) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(creds, null, 2))
  chmodSync(path, 0o600)
}

function loadCredentials(path: string): SavedCredentials {
  return JSON.parse(readFileSync(path, "utf8")) as SavedCredentials
}

function describeClose(code: number | undefined): string {
  if (code === 4002) return "Mac intentionally stopped Comet core (4002)."
  if (code === 4003) return "Device approval was rejected or removed on the Mac (4003)."
  if (code === 4008) return "Rate-limited by the bridge (4008)."
  return `Connection closed (code ${code ?? "unknown"}).`
}

async function connectAny(urls: readonly string[], deviceId: string, keypair: RemoteKeypair): Promise<ReferenceWireClient> {
  let lastError: unknown
  for (const url of urls) {
    try {
      return await connectRemote(url, { deviceId, keypair })
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Could not reach any bridge URL.")
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const keyfile = flag(rest, "--keyfile") ?? DEFAULT_KEYFILE

  if (command === "pair") {
    const uri = rest.find((a) => !a.startsWith("--"))
    if (!uri) throw new Error("Usage: bun core/test/wire/remote-cli.ts pair <comet://pair?...> [--name <name>] [--keyfile <path>]")
    const parsed = parsePairingUri(uri)
    const urls = [parsed.host ? `ws://${parsed.host}:${parsed.port}` : undefined, parsed.ip ? `ws://${parsed.ip}:${parsed.port}` : undefined].filter(
      (u): u is string => Boolean(u),
    )
    const name = flag(rest, "--name") ?? hostname()
    let lastError: unknown
    for (const url of urls) {
      try {
        const paired = await pairRemote(url, {
          pairingCode: parsed.code,
          name,
          onPending: ({ confirmCode }) => console.log(`Confirmation code: ${confirmCode} — approve on the Mac if the codes match.`),
        })
        saveCredentials(keyfile, { urls, deviceId: paired.deviceId, deviceName: paired.deviceName, keypair: paired.keypair })
        console.log(`Paired as ${paired.deviceName} (${paired.deviceId}). Saved credentials to ${keyfile}.`)
        paired.client.close()
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Pairing failed.")
  }

  if (command === "run") {
    const creds = loadCredentials(keyfile)
    const urlOverride = flag(rest, "--url")
    const urls = urlOverride ? [urlOverride] : creds.urls
    const client = await connectAny(urls, creds.deviceId, creds.keypair)
    try {
      await client.waitFor(() => client.tabs.length > 0 || client.recent.length >= 0, 5_000, "initial greet")
      console.log(`Connected as ${creds.deviceName}; open tabs: ${client.tabs.length}`)
      const promptText = flag(rest, "--prompt")
      if (promptText) {
        const targetTab = client.tabs[0]?.id
        if (!targetTab) throw new Error("No open tab on the Mac core to send --prompt to.")
        const startCount = client.tab(targetTab).items.length
        client.send({ type: "session.send", tabId: targetTab, text: promptText })
        await client.waitFor(
          () => client.closed || (client.tab(targetTab).items.length > startCount && !client.tab(targetTab).busy),
          60_000,
          "turn completion",
        )
        if (client.closed) throw new Error(describeClose(client.closeCode))
        const textItems = client.tab(targetTab).items.filter((i) => i.type === "text")
        console.log(textItems.at(-1)?.text ?? "(done)")
      }
    } finally {
      client.close()
    }
    return
  }

  console.error("Usage:\n  bun core/test/wire/remote-cli.ts pair <uri> [--name <name>] [--keyfile <path>]\n  bun core/test/wire/remote-cli.ts run [--url <ws://host:port>] [--keyfile <path>] [--prompt <text>]")
  process.exit(1)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
