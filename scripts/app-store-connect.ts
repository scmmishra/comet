import { createPrivateKey, sign } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

const HOST = "https://api.appstoreconnect.apple.com"
const KEYS = join(homedir(), ".appstoreconnect")
const LOCALE = "en-US"
// Apple refuses a token that lives longer than 20 minutes.
const TOKEN_SECONDS = 600

export type ApiKey = { keyId: string; issuerId: string; privateKey: string }
export type Build = { id: string; number: number; state: "PROCESSING" | "FAILED" | "INVALID" | "VALID" }
type Resource = { type: string; id: string; attributes: Record<string, unknown> }

/** Reads `~/.appstoreconnect/comet.json`, and the key it names from the folder where Apple's own tools look. */
export async function readApiKey(): Promise<ApiKey> {
  const config = Bun.file(join(KEYS, "comet.json"))
  if (!await config.exists()) throw new Error(`${config.name} is missing. ios/README.md says how to set up the App Store Connect key.`)
  const { keyId, issuerId } = await config.json()
  if (!keyId || !issuerId) throw new Error(`${config.name} must hold a keyId and an issuerId.`)
  const key = Bun.file(join(KEYS, "private_keys", `AuthKey_${keyId}.p8`))
  if (!await key.exists()) throw new Error(`${key.name} is missing.`)
  return { keyId, issuerId, privateKey: await key.text() }
}

export class AppStoreConnect {
  constructor(private readonly key: ApiKey) {}

  async appId(bundleId: string): Promise<string> {
    const [app] = await this.list("/v1/apps", { "filter[bundleId]": bundleId })
    if (!app) throw new Error(`The App Store Connect key reaches no app ${bundleId}. It may belong to another team.`)
    return app.id
  }

  async externalGroupId(appId: string, name: string): Promise<string> {
    const groups = await this.list("/v1/betaGroups", { "filter[app]": appId, "filter[name]": name, "filter[isInternalGroup]": "false" })
    const group = groups.find((each) => each.attributes.name === name)
    if (!group) throw new Error(`TestFlight has no external group named ${name}.`)
    return group.id
  }

  async buildInReview(appId: string, version: string): Promise<Build | undefined> {
    return (await this.builds(appId, version, { "filter[betaAppReviewSubmission.betaReviewState]": "WAITING_FOR_REVIEW,IN_REVIEW" }))[0]
  }

  async newestBuildInGroup(appId: string, version: string, groupId: string): Promise<Build | undefined> {
    return (await this.builds(appId, version, { "filter[betaGroups]": groupId })).sort((a, b) => b.number - a.number)[0]
  }

  async build(appId: string, version: string, number: number): Promise<Build | undefined> {
    return (await this.builds(appId, version, { "filter[version]": String(number) }))[0]
  }

  async setWhatToTest(buildId: string, whatsNew: string): Promise<void> {
    const notes = await this.list("/v1/betaBuildLocalizations", { "filter[build]": buildId, "filter[locale]": LOCALE })
    if (notes[0]) await this.send("PATCH", `/v1/betaBuildLocalizations/${notes[0].id}`, { type: "betaBuildLocalizations", id: notes[0].id, attributes: { whatsNew } })
    else await this.send("POST", "/v1/betaBuildLocalizations", { type: "betaBuildLocalizations", attributes: { locale: LOCALE, whatsNew }, relationships: { build: { data: { type: "builds", id: buildId } } } })
  }

  async notifyTestersOnApproval(buildId: string): Promise<void> {
    const { data } = await this.request("GET", `/v1/builds/${buildId}/buildBetaDetail`) as { data: Resource }
    await this.send("PATCH", `/v1/buildBetaDetails/${data.id}`, { type: "buildBetaDetails", id: data.id, attributes: { autoNotifyEnabled: true } })
  }

  async submitForReview(buildId: string): Promise<void> {
    await this.send("POST", "/v1/betaAppReviewSubmissions", { type: "betaAppReviewSubmissions", relationships: { build: { data: { type: "builds", id: buildId } } } })
  }

  async addToGroup(buildId: string, groupId: string): Promise<void> {
    await this.send("POST", `/v1/betaGroups/${groupId}/relationships/builds`, [{ type: "builds", id: buildId }])
  }

  private async builds(appId: string, version: string, filters: Record<string, string>): Promise<Build[]> {
    const builds = await this.list("/v1/builds", { "filter[app]": appId, "filter[preReleaseVersion.version]": version, ...filters })
    return builds.map(({ id, attributes }) => ({ id, number: Number(attributes.version), state: attributes.processingState as Build["state"] }))
  }

  private async list(path: string, query: Record<string, string>): Promise<Resource[]> {
    return (await this.request("GET", `${path}?${new URLSearchParams({ ...query, limit: "200" })}`) as { data: Resource[] }).data
  }

  private async send(method: "POST" | "PATCH", path: string, data: unknown): Promise<void> {
    await this.request(method, path, { data })
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(HOST + path, {
      method,
      headers: { authorization: `Bearer ${this.token()}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`App Store Connect refused ${method} ${path.split("?")[0]} (${response.status}): ${reason(text)}`)
    return text ? JSON.parse(text) : undefined
  }

  private token(): string {
    const now = Math.floor(Date.now() / 1000)
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const unsigned = `${part({ alg: "ES256", kid: this.key.keyId, typ: "JWT" })}.${part({ iss: this.key.issuerId, iat: now, exp: now + TOKEN_SECONDS, aud: "appstoreconnect-v1" })}`
    const signature = sign("sha256", Buffer.from(unsigned), { key: createPrivateKey(this.key.privateKey), dsaEncoding: "ieee-p1363" })
    return `${unsigned}.${signature.toString("base64url")}`
  }
}

function reason(text: string): string {
  try {
    return (JSON.parse(text) as { errors: { detail: string }[] }).errors.map((error) => error.detail).join(" ")
  } catch {
    return text.slice(0, 300)
  }
}
