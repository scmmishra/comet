import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import type { BackgroundTask, ThreadEvent } from "@comet/protocol"
import { isSubagentTask } from "./subagents"

export class BackgroundTasks {
  private tasks: BackgroundTask[] = []

  constructor(private readonly emit: (event: ThreadEvent) => void) {}

  handle(message: SDKMessage, now = Date.now()) {
    if (message.type !== "system" || message.subtype !== "background_tasks_changed") return
    const seen = new Map(this.tasks.map((task) => [task.id, task.startedAt]))
    this.tasks = message.tasks
      .filter((task) => !task.ambient && !isSubagentTask(task.task_type))
      .map((task) => ({ id: task.task_id, label: firstLine(task.description), startedAt: seen.get(task.task_id) ?? now }))
    this.emit({ kind: "background", tasks: this.tasks })
  }

  get running() {
    return this.tasks.length > 0
  }

  clear() {
    if (!this.tasks.length) return
    this.tasks = []
    this.emit({ kind: "background", tasks: this.tasks })
  }
}

function firstLine(text: string) {
  return text.split("\n").map((line) => line.trim()).find(Boolean) ?? ""
}
