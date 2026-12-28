// Sends what is on origin/main to the Friends group in TestFlight, as a new build of the iOS app.
//   mise run testflight
// It works in a copy of the repo of its own, so work in progress in this checkout never reaches a build.
import { $ } from "bun"
import { mkdtemp, open, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AppStoreConnect, readApiKey, type Build } from "./app-store-connect"

const ROOT = join(import.meta.dir, "..")
const BUNDLE_ID = "com.shivammishra.comet"
const TEAM = "29V48RL5RK"
const GROUP = "Friends"
const PROJECT = "ios/Comet.xcodeproj/project.pbxproj"
const WHAT_TO_TEST_LIMIT = 4000
const PROCESSING_POLL_MS = 20_000
const PROCESSING_LIMIT_MS = 45 * 60_000

const EXPORT_OPTIONS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>${TEAM}</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
`

function say(message: string) {
  console.log(`→ ${message}`)
}

function setting(project: string, name: string): string {
  const values = new Set([...project.matchAll(new RegExp(`${name} = (.+);`, "g"))].map((match) => match[1]!))
  if (values.size !== 1) throw new Error(`${PROJECT} must have one ${name}, and has ${values.size}.`)
  return [...values][0]!
}

/** Keeps the log of a command that fails, and shows only its end. */
async function logged(name: string, cwd: string, command: string[]) {
  const log = join(tmpdir(), `comet-${name}.log`)
  const file = await open(log, "w")
  const code = await Bun.spawn(command, { cwd, stdin: "ignore", stdout: file.fd, stderr: file.fd }).exited
  await file.close()
  if (code !== 0) throw new Error(`${command[0]} failed. The whole log is ${log}.\n${(await Bun.file(log).text()).trimEnd().split("\n").slice(-25).join("\n")}`)
  await rm(log)
}

/** The features and fixes of the iOS app since the build the testers have, newest first. */
async function whatToTest(repo: string, last: Build | undefined): Promise<string> {
  const since = last && (await $`git log --reverse --format=%H -S${`CURRENT_PROJECT_VERSION = ${last.number};`} -- ${PROJECT}`.cwd(repo).text()).split("\n")[0]
  const subjects = since ? (await $`git log --format=%s ${since}..HEAD -- ios`.cwd(repo).text()).split("\n") : []
  let notes = ""
  for (const subject of subjects) {
    const change = /^(?:feat|fix|perf)\(ios\)!?: (.+)$/.exec(subject)?.[1]
    if (!change) continue
    const line = `- ${change[0]!.toUpperCase()}${change.slice(1)}\n`
    if (notes.length + line.length > WHAT_TO_TEST_LIMIT) break
    notes += line
  }
  return notes.trimEnd() || "Small fixes and improvements."
}

async function processed(connect: AppStoreConnect, appId: string, version: string, number: number): Promise<Build> {
  const end = Date.now() + PROCESSING_LIMIT_MS
  while (Date.now() < end) {
    const build = await connect.build(appId, version, number)
    if (build?.state === "VALID") return build
    if (build && build.state !== "PROCESSING") throw new Error(`Apple could not process build ${number} (${build.state}). Its email says why.`)
    await Bun.sleep(PROCESSING_POLL_MS)
  }
  throw new Error(`Apple still processes build ${number}. Once it is done, add it to ${GROUP} in App Store Connect.`)
}

async function release(folder: string) {
  const connect = new AppStoreConnect(await readApiKey())
  const appId = await connect.appId(BUNDLE_ID)
  const groupId = await connect.externalGroupId(appId, GROUP)

  const repo = join(folder, "comet")
  const origin = (await $`git remote get-url origin`.cwd(ROOT).text()).trim()
  await $`git clone --quiet --branch main --reference ${ROOT} ${origin} ${repo}`
  const project = await Bun.file(join(repo, PROJECT)).text()
  const version = setting(project, "MARKETING_VERSION")
  const number = Number(setting(project, "CURRENT_PROJECT_VERSION")) + 1

  // Apple reviews one build of a version at a time.
  const waiting = await connect.buildInReview(appId, version)
  if (waiting) throw new Error(`Apple still reviews build ${waiting.number} of ${version}. Run this again once it is approved.`)
  const notes = await whatToTest(repo, await connect.newestBuildInGroup(appId, version, groupId))

  say("Testing CometKit")
  await logged("testflight-test", repo, ["swift", "test", "--package-path", "ios/CometKit"])

  say(`Building ${version} (${number})`)
  await Bun.write(join(repo, PROJECT), project.replaceAll(/CURRENT_PROJECT_VERSION = .+;/g, `CURRENT_PROJECT_VERSION = ${number};`))
  const archive = join(folder, "Comet.xcarchive")
  await logged("testflight-archive", repo, [
    "xcodebuild", "archive", "-project", "ios/Comet.xcodeproj", "-scheme", "Comet", "-destination", "generic/platform=iOS",
    "-configuration", "Release", "-derivedDataPath", join(folder, "derived"), "-archivePath", archive, "-allowProvisioningUpdates",
  ])
  const team = (await $`/usr/libexec/PlistBuddy -c ${"Print :ApplicationProperties:Team"} ${join(archive, "Info.plist")}`.text()).trim()
  if (team !== TEAM) throw new Error(`The app is signed by team ${team}, not ${TEAM}.`)

  // Pushed before the upload, since Apple never takes a build number twice.
  await $`git commit --quiet -m ${`chore(ios): raise the build number to ${number} for TestFlight`} -- ${PROJECT}`.cwd(repo)
  await $`git push --quiet origin main`.cwd(repo)

  say("Uploading")
  const options = join(folder, "ExportOptions.plist")
  await Bun.write(options, EXPORT_OPTIONS)
  await logged("testflight-upload", repo, [
    "xcodebuild", "-exportArchive", "-archivePath", archive, "-exportOptionsPlist", options, "-exportPath", join(folder, "export"), "-allowProvisioningUpdates",
  ])

  say("Waiting for Apple to process the build")
  const build = await processed(connect, appId, version, number)
  await connect.setWhatToTest(build.id, notes)
  await connect.notifyTestersOnApproval(build.id)
  await connect.submitForReview(build.id)
  await connect.addToGroup(build.id, groupId)
  say(`${version} (${number}) goes to ${GROUP} once Apple approves it. What to test:\n${notes}`)
}

const folder = await mkdtemp(join(tmpdir(), "comet-testflight-"))
try {
  await release(folder)
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await rm(folder, { recursive: true, force: true })
}
