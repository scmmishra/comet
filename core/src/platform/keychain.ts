import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { z } from "zod"
import { parseJson } from "./data-files"
import { execOutput } from "./environment"

const ACCOUNT = "comet", KEY_BYTES = 32, CIPHER = "aes-256-gcm"

export const SealedSchema = z.object({ iv: z.string(), tag: z.string(), data: z.string() })
export type Sealed = Readonly<z.infer<typeof SealedSchema>>
type SecurityResult = { readonly code: number; readonly stdout: string; readonly stderr: string }
export type SecurityRunner = (args: readonly string[], input?: string) => Promise<SecurityResult>
/** Where one 32 byte key is kept. `make` replaces the key that is there. */
export type KeyStore = { find(): Promise<Buffer | undefined>; make(): Promise<Buffer> }

export function memoryKey(): KeyStore {
  let key: Buffer | undefined
  return { find: async () => key, make: async () => (key = randomBytes(KEY_BYTES)) }
}

// Comet.app is signed ad hoc, so each build is a new code identity. An item the bundled Bun wrote
// itself (Bun.secrets) would ask for the password after every update. Items written through
// Apple's `security` tool keep one access list. `security -i` takes a line of about 4,000
// characters at most, too short for some secrets, so the Keychain holds only a key, and the
// secrets sit in a file sealed with it.
export function keychainKey(service: string, runner: SecurityRunner = runSecurity): KeyStore {
  const failed = (action: string, { stderr }: SecurityResult) => new Error(`Comet could not ${action} the "${service}" in the Keychain${stderr.trim() ? `: ${stderr.trim()}` : "."}`)
  return {
    async find() {
      const res = await runner(["find-generic-password", "-a", ACCOUNT, "-s", service, "-w"])
      if (res.code === 44) return undefined
      if (res.code !== 0) throw failed("read", res)
      const found = b64(res.stdout.trim())
      return found.length === KEY_BYTES ? found : undefined
    },
    // The key goes on stdin, never on argv, where other programs and command-line logs can read it.
    // Base64 keeps it printable, so `find-generic-password -w` prints it as text instead of hex.
    async make() {
      const made = randomBytes(KEY_BYTES), hex = Buffer.from(made.toString("base64")).toString("hex")
      const res = await runner(["-i"], `add-generic-password -U -a "${ACCOUNT}" -s "${service}" -X "${hex}"\n`)
      if (res.code !== 0) throw failed("save", res)
      return made
    },
  }
}

/** `owner` is authenticated with the value, so what is sealed for one owner does not open for another. */
export function sealJson(value: unknown, key: Buffer, owner: string): Sealed {
  const iv = randomBytes(12), cipher = createCipheriv(CIPHER, key, iv).setAAD(Buffer.from(owner))
  return { iv: iv.toString("base64"), data: Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]).toString("base64"), tag: cipher.getAuthTag().toString("base64") }
}

export function openJson(sealed: Sealed, key: Buffer, owner: string): unknown {
  try {
    const decipher = createDecipheriv(CIPHER, key, b64(sealed.iv)).setAAD(Buffer.from(owner)).setAuthTag(b64(sealed.tag))
    return parseJson(Buffer.concat([decipher.update(b64(sealed.data)), decipher.final()]).toString("utf8"))
  } catch { return undefined }
}

const b64 = (s: string) => Buffer.from(s, "base64")
const runSecurity: SecurityRunner = (args, stdin) => execOutput(["/usr/bin/security", ...args], { stdin })
