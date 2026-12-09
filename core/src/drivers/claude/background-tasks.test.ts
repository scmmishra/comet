import type { ThreadEvent } from "@comet/protocol"
import { expect, test } from "bun:test"
import { BackgroundTasks } from "./background-tasks"

const changed = (tasks: object[]) => ({ type: "system", subtype: "background_tasks_changed", tasks, uuid: "u", session_id: "s" }) as never

test("keeps the live background commands, leaving out subagents and housekeeping, and keeps each one's start", () => {
  const events: ThreadEvent[] = []
  const tasks = new BackgroundTasks((event) => events.push(event))
  tasks.handle(changed([
    { task_id: "b1", task_type: "local_bash", description: "clueless review --pr 16542" },
    { task_id: "a1", task_type: "local_agent", description: "Explore the importer" },
    { task_id: "w1", task_type: "monitor", description: "watch", ambient: true },
  ]), 1000)
  expect(events.at(-1)).toEqual({ kind: "background", tasks: [{ id: "b1", label: "clueless review --pr 16542", startedAt: 1000 }] })

  tasks.handle(changed([
    { task_id: "b1", task_type: "local_bash", description: "clueless review --pr 16542" },
    { task_id: "b2", task_type: "local_bash", description: "npm run dev" },
  ]), 5000)
  expect(events.at(-1)).toEqual({ kind: "background", tasks: [{ id: "b1", label: "clueless review --pr 16542", startedAt: 1000 }, { id: "b2", label: "npm run dev", startedAt: 5000 }] })

  tasks.handle(changed([]), 9000)
  expect(events.at(-1)).toEqual({ kind: "background", tasks: [] })
})

test("reads only the message that lists the background tasks", () => {
  const events: ThreadEvent[] = []
  const tasks = new BackgroundTasks((event) => events.push(event))
  tasks.handle({ type: "assistant", uuid: "a1", parent_tool_use_id: null, message: { content: [] } } as never)
  tasks.handle({ type: "system", subtype: "task_started", task_id: "b1", task_type: "local_bash", description: "npm run dev" } as never)
  expect(events).toEqual([])
})

test("runs while a command is listed, and empties the list once when the process is gone", () => {
  const events: ThreadEvent[] = []
  const tasks = new BackgroundTasks((event) => events.push(event))
  expect(tasks.running).toBe(false)
  tasks.handle(changed([{ task_id: "b1", task_type: "local_bash", description: "npm run dev" }]), 1000)
  expect(tasks.running).toBe(true)

  tasks.clear()
  expect(tasks.running).toBe(false)
  expect(events.at(-1)).toEqual({ kind: "background", tasks: [] })
  // An empty list has nothing to tell the app.
  tasks.clear()
  expect(events).toHaveLength(2)
})

test("labels a multi-line command by its first line", () => {
  const events: ThreadEvent[] = []
  const tasks = new BackgroundTasks((event) => events.push(event))
  tasks.handle(changed([{ task_id: "b1", task_type: "local_bash", description: "\n  mkdir -p /tmp/clueless && cd /tmp/clueless\nclueless review --pr 16542\n" }]), 1000)
  expect(events.at(-1)).toEqual({ kind: "background", tasks: [{ id: "b1", label: "mkdir -p /tmp/clueless && cd /tmp/clueless", startedAt: 1000 }] })
})
