import type { PermissionAnswer, ThreadItem } from "@comet/protocol"
import type { Emit } from "./driver"

export type RequestItem = Extract<ThreadItem, { type: "permission" | "question" }>
export type QuestionAnswers = Readonly<Record<string, string>> | undefined

/** A request waiting for the user: the item that shows it, and what gives the driver its reply. */
export interface OpenRequest<Reply> {
  readonly item: RequestItem
  readonly resolve: (reply: Reply) => void
}

/**
 * Shared Engine broker for open permission and question requests by request id.
 * Tracks items in flight, enforces idempotent single settlement, type-guards answers, and clears open requests on stop/close.
 */
export class RequestBroker<Reply, R extends OpenRequest<Reply> = OpenRequest<Reply>> {
  private readonly open = new Map<string, R>()

  constructor(private readonly emit: Emit) {}

  add(request: R) {
    this.open.set(request.item.requestId, request)
    this.emit({ kind: "item", item: request.item })
  }

  /** Whether any request waits for the user. */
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

  /** Opens a request, awaits its settlement promise, and returns the resolved reply. */
  hold<CustomReply = Reply>(build: (resolve: (reply: CustomReply) => void) => Omit<R, "resolve">): Promise<CustomReply> {
    return new Promise<CustomReply>((resolve) => {
      const request = { ...build(resolve), resolve: resolve as unknown as (reply: Reply) => void } as R
      this.add(request)
    })
  }

  /** Gives the driver its reply and marks the request's item answered. Stale or duplicate settles are ignored. */
  settle(request: R, reply: Reply): boolean {
    if (this.open.get(request.item.requestId) !== request) return false
    this.open.delete(request.item.requestId)
    this.emit({ kind: "item", item: { ...request.item, answered: true } })
    request.resolve(reply)
    return true
  }

  /** Answers an open permission request if its id and type match. */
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

  /** Answers an open question request if its id and type match. */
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

  /** Settles every open request, such as when a turn stops or closes. */
  settleAll(reply: (request: R) => Reply) {
    for (const request of [...this.open.values()]) this.settle(request, reply(request))
  }
}

export { RequestBroker as Requests }
