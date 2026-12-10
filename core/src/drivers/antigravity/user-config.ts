import { existsSync, lstatSync, mkdirSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { APP_DATA, geminiHome } from "./home"

// MCP configs stay unlinked, so agy reaches MCP servers only through Comet's gateway. agy loads skills itself.
const LINKS: readonly (readonly [link: string, target: string])[] = [
  ["AGENTS.md", "AGENTS.md"],
  ["GEMINI.md", "GEMINI.md"],
  ["config/skills.json", "config/skills.json"],
  ["config/skills", "config/skills"],
  [`${APP_DATA}/skills`, "antigravity-cli/skills"],
]

const REMOVED_LINKS: readonly (readonly [link: string, target: string])[] = [["config/mcp_config.json", "config/mcp_config.json"]]

export function linkUserConfig(userGemini = join(homedir(), ".gemini"), home = geminiHome()) {
  for (const [link, target] of LINKS) {
    try {
      linkOne(join(home, link), join(userGemini, target))
    } catch {
    }
  }
  for (const [link, target] of REMOVED_LINKS) {
    try {
      unlinkTarget(join(home, link), join(userGemini, target))
    } catch {
    }
  }
}

function linkOne(link: string, target: string) {
  const present = lstatOrUndefined(link)
  if (present?.isSymbolicLink()) {
    if (existsSync(target) && readlinkSync(link) === target) return
    unlinkSync(link)
  } else if (present?.isFile() && present.size === 0) unlinkSync(link)
  else if (present?.isDirectory()) rmdirSync(link)
  else if (present) return
  if (!existsSync(target)) return
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(target, link)
}

function unlinkTarget(link: string, expectedTarget: string) {
  const present = lstatOrUndefined(link)
  if (present?.isSymbolicLink() && readlinkSync(link) === expectedTarget) {
    unlinkSync(link)
  }
}

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}
