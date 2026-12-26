import { taskNoticePrompt, taskReportPrompt } from "../engine/handoff"

/** What Comet tells an agent about a task it delegated: how a run ended, or that the task asks a question. */
export interface TaskNews { readonly id: string; readonly text: string }
type About = { readonly task: string; readonly run?: number; readonly question?: string }

// A queue keeps only the id and the text of a message, also over a restart, so the id says what the message is about.
const NEWS_ID = /^news:[^:]+:([^:]+):(run|pointer|question):(.+)$/s
const newsId = (task: string, kind: "run" | "pointer" | "question", which: string | number) => `news:${crypto.randomUUID()}:${task}:${kind}:${which}`

export const reportNews = (task: string, run: number, report: string, line: string): TaskNews => ({ id: newsId(task, "run", run), text: taskReportPrompt(report, line) })
/** A report that only says where to read the result. The parent's agent has the result once it has read it there. */
export const pointerNews = (task: string, run: number, report: string, line: string): TaskNews => ({ id: newsId(task, "pointer", run), text: taskReportPrompt(report, line) })
export const stopNews = (task: string, run: number, notice: string, line: string): TaskNews => ({ id: newsId(task, "run", run), text: taskNoticePrompt(notice, line) })
export const questionNews = (task: string, requestId: string, notice: string, line: string): TaskNews => ({ id: newsId(task, "question", requestId), text: taskNoticePrompt(notice, line) })

export function newsAbout(id: string): About | undefined {
  const [, task, kind, which] = NEWS_ID.exec(id) ?? []
  if (!task || !which) return undefined
  return { task, ...(kind === "run" ? { run: Number(which) } : kind === "question" ? { question: which } : {}) }
}
