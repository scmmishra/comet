import { expect, test } from "bun:test"
import { CLIENT_MESSAGES, CORE_MESSAGES } from "./fixtures"
import type { ClientMessage, CoreMessage, ThreadEvent, ThreadItem } from "./index"

const REQUIRED_CORE_TYPES: Record<CoreMessage["type"], true> = {
  "agent.patch": true,
  agents: true,
  "core.status": true,
  "devices.state": true,
  asset: true,
  error: true,
  file: true,
  "file.found": true,
  "file.show": true,
  "file.checked": true,
  "fs.entries": true,
  "launch.consumed": true,
  "files.found": true,
  layout: true,
  mcp: true,
  "mcp.servers": true,
  "mcp.server.saved": true,
  notice: true,
  "panel.show": true,
  "plugin.ops": true,
  plugins: true,
  skills: true,
  project: true,
  queue: true,
  recent: true,
  review: true,
  "review.show": true,
  "session.event": true,
  "session.history": true,
  "session.older": true,
  "session.rows": true,
  "session.rows.patch": true,
  "session.unsent": true,
  settings: true,
  "subagent.loaded": true,
  setups: true,
  "tab.mode": true,
  "tab.moved": true,
  "tab.moving": true,
  welcome: true,
  "tab.reopened": true,
  "tab.title": true,
  tabs: true,
  "terminal.exit": true,
  "thread.branch": true,
  "thread.forked": true,
  "thread.rewound": true,
  "thread.session": true,
  widths: true,
  "worktree.losses": true,
  "worktree.removed": true,
  "worktree.waitEnded": true,
}

const REQUIRED_CLIENT_TYPES: Record<ClientMessage["type"], true> = {
  "agent.cancel": true,
  "agent.install": true,
  "agent.signIn": true,
  "agent.update": true,
  "agents.get": true,
  "asset.get": true,
  "branch.restore": true,
  cancel: true,
  "core.status": true,
  "core.stop": true,
  "commands.remove": true,
  "commands.run": true,
  "commands.save": true,
  "commands.stop": true,
  "devices.awake": true,
  "devices.get": true,
  "devices.pair.approve": true,
  "devices.pair.cancel": true,
  "devices.pair.decline": true,
  "devices.pair.start": true,
  "devices.remove": true,
  "devices.rename": true,
  "devices.toggle": true,
  "file.check": true,
  "file.find": true,
  "fs.list": true,
  "launch.consume": true,
  "file.open": true,
  "file.read": true,
  "files.search": true,
  hello: true,
  "layout.get": true,
  "layout.visible": true,
  "mcp.get": true,
  "mcp.toggle": true,
  "mcp.servers.get": true,
  "mcp.server.save": true,
  "mcp.server.remove": true,
  "mcp.server.enable": true,
  "mcp.server.signIn": true,
  "mcp.server.signInComplete": true,
  "mcp.server.signOut": true,
  "mcp.server.cancel": true,
  "mcp.server.start": true,
  "panel.close": true,
  "panel.open": true,
  "permission.answer": true,
  "plugin.add": true,
  "plugin.command": true,
  "plugin.event": true,
  "plugin.remove": true,
  "plugin.setting": true,
  "plugin.toggle": true,
  "plugins.get": true,
  "plugins.reload": true,
  "plugins.update": true,
  "skill.add": true,
  "skill.link": true,
  "skill.remove": true,
  "skills.get": true,
  "skills.update": true,
  "project.get": true,
  "question.answer": true,
  "queue.remove": true,
  "queue.resume": true,
  "queue.send": true,
  "review.get": true,
  "session.forceStop": true,
  "session.interrupt": true,
  "session.send": true,
  "settings.update": true,
  "setup.open": true,
  "setups.get": true,
  "tab.move": true,
  "tab.reopen": true,
  "tabs.save": true,
  "subagent.load": true,
  "tasks.stop": true,
  "terminal.open": true,
  "terminal.resize": true,
  "terminal.host": true,
  "terminal.clear": true,
  "thread.clear": true,
  "thread.delete": true,
  "thread.fork": true,
  "thread.load": true,
  "thread.older": true,
  "thread.rename": true,
  "thread.resume": true,
  "thread.rewind": true,
  "usage.get": true,
  "widths.save": true,
  "window.focus": true,
  "worktree.check": true,
  "worktree.remove": true,
}

const REQUIRED_ITEM_TYPES: Record<ThreadItem["type"], true> = {
  changes: true,
  compaction: true,
  error: true,
  handoff: true,
  notice: true,
  permission: true,
  question: true,
  result: true,
  text: true,
  thinking: true,
  tool: true,
  user: true,
  visual: true,
}

const REQUIRED_EVENT_KINDS: Record<ThreadEvent["kind"], true> = {
  background: true,
  context: true,
  init: true,
  item: true,
  "items.remove": true,
  retry: true,
  status: true,
  stopping: true,
  subagent: true,
  "subagent.items": true,
  "subagent.items.remove": true,
  "subagent.meta": true,
  "subagents.drop": true,
  "subagents.earlier": true,
  "text.delta": true,
  "thought.delta": true,
}

test("CORE_MESSAGES covers every CoreMessage variant", () => {
  const seen = new Set(CORE_MESSAGES.map((message) => message.type))
  const missing = Object.keys(REQUIRED_CORE_TYPES).filter((type) => !seen.has(type as CoreMessage["type"]))
  expect(missing).toEqual([])
})

test("CLIENT_MESSAGES covers every ClientMessage variant", () => {
  const seen = new Set(CLIENT_MESSAGES.map((message) => message.type))
  const missing = Object.keys(REQUIRED_CLIENT_TYPES).filter((type) => !seen.has(type as ClientMessage["type"]))
  expect(missing).toEqual([])
})

test("session.history and session.event fixtures cover every ThreadItem and ThreadEvent variant", () => {
  const seenItems = new Set<ThreadItem["type"]>()
  const seenEvents = new Set<ThreadEvent["kind"]>()
  for (const message of CORE_MESSAGES) {
    if (message.type === "session.history") {
      for (const item of message.items) seenItems.add(item.type)
    } else if (message.type === "session.event") {
      seenEvents.add(message.event.kind)
    }
  }
  const missingItems = Object.keys(REQUIRED_ITEM_TYPES).filter((type) => !seenItems.has(type as ThreadItem["type"]))
  const missingEvents = Object.keys(REQUIRED_EVENT_KINDS).filter((kind) => !seenEvents.has(kind as ThreadEvent["kind"]))
  expect(missingItems).toEqual([])
  expect(missingEvents).toEqual([])
})
