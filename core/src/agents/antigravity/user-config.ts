import { existsSync, lstatSync, mkdirSync, readlinkSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { APP_DATA, geminiHome } from "./home"

/**
 * What Comet's Gemini folder takes from the user's own `~/.gemini`, as T3 Code links it: the global rules,
 * the skills and the MCP servers. Each is a path below either folder. The CLI keeps its own skills below
 * its app data folder, which is `antigravity-cli` in `~/.gemini` and `APP_DATA` in Comet's.
 */
const LINKS: readonly (readonly [link: string, target: string])[] = [
  ["AGENTS.md", "AGENTS.md"],
  ["GEMINI.md", "GEMINI.md"],
  ["config/skills.json", "config/skills.json"],
  ["config/mcp_config.json", "config/mcp_config.json"],
  ["config/skills", "config/skills"],
  [`${APP_DATA}/skills`, "antigravity-cli/skills"],
]

/**
 * Links the user's global Antigravity setup into Comet's Gemini folder, so a session in Comet reads it as
 * the user's own `agy` does. Comet's folder stays apart for the rest, such as conversations and hooks. A
 * link whose target is gone is removed. An empty file or folder the CLI made in a link's place is replaced,
 * and anything else there is kept. A link that fails is skipped, since the agent runs without it.
 */
export function linkUserConfig(userGemini = join(homedir(), ".gemini"), home = geminiHome()) {
  for (const [link, target] of LINKS) {
    try {
      linkOne(join(home, link), join(userGemini, target))
    } catch {
      // The session runs without this part of the user's setup.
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

function lstatOrUndefined(path: string) {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}
