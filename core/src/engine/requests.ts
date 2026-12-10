import type { PermissionAnswer, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

export type RequestItem = Extract<ThreadItem, { type: "permission" | "question" }>
export type QuestionAnswers = Readonly<Record<string, string>> | undefined

export interface OpenRequest<Reply> {
  readonly item: RequestItem
  readonly resolve: (reply: Reply) => void
}

export class RequestBroker<Reply, R extends OpenRequest<Reply> = OpenRequest<Reply>> {
  private readonly open = new Map<string, R>()

  constructor(private readonly emit: Emit) {}

  add(request: R) {
    this.open.set(request.item.requestId, request)
    this.emit({ kind: "item", item: request.item })
  }

  get waiting(): boolean {
    return this.open.size > 0
  }

  has(requestId: string): boolean {
    return this.open.has(requestId)
  }

  get(requestId: string): R | undefined {
    return this.open.get(requestId)
  }

  find(matches: (request: R) => boolean): R | undefined {
    return [...this.open.values()].find(matches)
  }

  hold<CustomReply = Reply>(build: (resolve: (reply: CustomReply) => void) => Omit<R, "resolve">): Promise<CustomReply> {
    return new Promise<CustomReply>((resolve) => {
      const request = { ...build(resolve), resolve: resolve as unknown as (reply: Reply) => void } as R
      this.add(request)
    })
  }

  settle(request: R, reply: Reply): boolean {
    if (this.open.get(request.item.requestId) !== request) return false
    this.open.delete(request.item.requestId)
    this.emit({ kind: "item", item: { ...request.item, answered: true } })
    request.resolve(reply)
    return true
  }

  answerPermission(
    requestId: string,
    answer: PermissionAnswer,
    buildReply: (request: R, answer: PermissionAnswer) => Reply | undefined,
    after?: (request: R, reply: Reply) => void,
  ): boolean {
    const request = this.open.get(requestId)
    if (request?.item.type !== "permission") return false
    const reply = buildReply(request, answer)
    if (reply === undefined) return false
    if (!this.settle(request, reply)) return false
    after?.(request, reply)
    return true
  }

  answerQuestion(
    requestId: string,
    answers: QuestionAnswers,
    buildReply: (request: R, answers: QuestionAnswers) => Reply | undefined,
    after?: (request: R, reply: Reply) => void,
  ): boolean {
    const request = this.open.get(requestId)
    if (request?.item.type !== "question") return false
    const reply = buildReply(request, answers)
    if (reply === undefined) return false
    if (!this.settle(request, reply)) return false
    after?.(request, reply)
    return true
  }

  settleAll(reply: (request: R) => Reply) {
    for (const request of [...this.open.values()]) this.settle(request, reply(request))
  }
}
