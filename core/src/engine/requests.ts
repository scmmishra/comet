import type { PermissionAnswer, Question, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

export type RequestItem = Extract<ThreadItem, { type: "permission" | "question" }>
export type QuestionAnswers = Readonly<Record<string, string>> | undefined
/** What an answer is filed under in `QuestionAnswers`. The apps use the same rule. */
export const questionKey = ({ id, question }: Question) => id ?? question
export interface OpenRequest<Reply> { readonly item: RequestItem; readonly resolve: (reply: Reply) => void }

export class RequestBroker<Reply, R extends OpenRequest<Reply> = OpenRequest<Reply>> {
  private readonly open = new Map<string, R>()
  constructor(private readonly emit: Emit) {}

  get waiting() { return this.open.size > 0 }
  has = (requestId: string) => this.open.has(requestId)
  get = (requestId: string) => this.open.get(requestId)
  find = (matches: (request: R) => boolean) => [...this.open.values()].find(matches)

  add(request: R) {
    this.open.set(request.item.requestId, request)
    this.emit({ kind: "item", item: request.item })
  }

  hold<CustomReply = Reply>(build: (resolve: (reply: CustomReply) => void) => Omit<R, "resolve">): Promise<CustomReply> {
    return new Promise<CustomReply>((resolve) => this.add({ ...build(resolve), resolve: resolve as unknown as (reply: Reply) => void } as R))
  }

  settle(request: R, reply: Reply): boolean {
    if (this.open.get(request.item.requestId) !== request) return false
    this.open.delete(request.item.requestId)
    this.emit({ kind: "item", item: { ...request.item, answered: true } })
    request.resolve(reply)
    return true
  }

  private answer<Input>(type: RequestItem["type"], requestId: string, input: Input, build: (request: R, input: Input) => Reply | undefined, after?: (request: R, reply: Reply) => void): boolean {
    const request = this.open.get(requestId)
    if (request?.item.type !== type) return false
    const reply = build(request, input)
    if (reply === undefined || !this.settle(request, reply)) return false
    after?.(request, reply)
    return true
  }

  answerPermission(requestId: string, answer: PermissionAnswer, buildReply: (request: R, answer: PermissionAnswer) => Reply | undefined, after?: (request: R, reply: Reply) => void) {
    return this.answer("permission", requestId, answer, buildReply, after)
  }

  answerQuestion(requestId: string, answers: QuestionAnswers, buildReply: (request: R, answers: QuestionAnswers) => Reply | undefined, after?: (request: R, reply: Reply) => void) {
    return this.answer("question", requestId, answers, buildReply, after)
  }

  settleAll(reply: (request: R) => Reply) {
    for (const request of [...this.open.values()]) this.settle(request, reply(request))
  }
}
