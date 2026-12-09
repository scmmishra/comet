import { existsSync, lstatSync, mkdirSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { APP_DATA, geminiHome } from "./home"

/**
 * What Comet's Gemini folder still shares with the user's own `~/.gemini`: only global rules files.
 * Skills and external MCP configs live in Comet's unified SkillsRegistry and McpGateway instead, so
 * linking them here would leak harness-native MCP servers/skills outside Comet's strict gateway.
 */
const LINKS: readonly (readonly [link: string, target: string])[] = [
  ["AGENTS.md", "AGENTS.md"],
  ["GEMINI.md", "GEMINI.md"],
]

/** Legacy symlinks created by earlier versions of Comet that must be cleaned up when pointing into `userGemini`. */
const REMOVED_LINKS: readonly (readonly [link: string, target: string])[] = [
  ["config/skills.json", "config/skills.json"],
  ["config/mcp_config.json", "config/mcp_config.json"],
  ["config/skills", "config/skills"],
  [`${APP_DATA}/skills`, "antigravity-cli/skills"],
]

/**
 * Links the user's global Antigravity rules files into Comet's Gemini folder and unlinks any legacy
 * MCP/skill symlinks previously created pointing into `userGemini`. Non-symlink files in Comet's folder
 * are preserved untouched.
 */
export function linkUserConfig(userGemini = join(homedir(), ".gemini"), home = geminiHome()) {
  for (const [link, target] of LINKS) {
    try {
      linkOne(join(home, link), join(userGemini, target))
    } catch {
      // The session runs without this part of the user's setup.
    }
  }
  for (const [link, target] of REMOVED_LINKS) {
    try {
      unlinkTarget(join(home, link), join(userGemini, target))
    } catch {
      // Best-effort cleanup.
    }
  }
}

function linkOne(link: string, target: string) {
  const present = lstatOrUndefined(link)
  if (present?.isSymbolicLink()) {
    if (existsSync(target) && readlinkSync(link) === target) return
    unlinkSync(link)
  } else if (present?.isFile() && present.size === 0) unlinkSync(link)
  // rmdir refuses a folder that holds anything, which is kept.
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
