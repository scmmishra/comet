import type { PermissionMode, Question } from "@comet/protocol"
import type { RpcError } from "../json-rpc"
import type { Process } from "../process"
import type { ConnectOptions } from "./connection"
import type { AvailableCommand, ConfigOption, ElicitationRequest, ElicitationResponse, InitializeResult, PermissionRequest, SessionUpdate, StopReason, ToolCall } from "./protocol"
import type { ToolReader } from "./tools"

/**
 * One ACP agent, as `AcpSession` runs it. ACP fixes the messages, and each agent fills in what the
 * protocol leaves to it: the process to start, how to connect, its mode names, where its tool calls keep
 * their command, and what a sign-in looks like. The optional hooks cover what only some agents do.
 */
export interface AcpFlavor {
  /**
   * Starts the agent's process in a folder. It throws a sentence the user reads when the agent cannot start.
   * The process should come from `explainEnd`, so that when it ends, the error says how and what it printed.
   */
  launch(dir: string): Process
  readonly connect: ConnectOptions
  /**
   * Waits, once a new process opened its session, for what the agent loads only after that, such as the
   * user's MCP servers, so the first prompt finds it. It ends once the process does, and never throws.
   */
  loaded?(process: Process): Promise<void>
  /** The agent's mode for one of Comet's permission modes. */
  modeId(mode: PermissionMode): string
  readonly tools: ToolReader
  /**
   * The `_meta` of a session's setup that adds Comet's instructions for its tools to the agent's system prompt,
   * for an agent whose answer to `initialize` says it takes them. Undefined sends them with the first message.
   */
  instructionsMeta?(agent: InitializeResult, instructions: string): Readonly<Record<string, unknown>> | undefined
  /** Whether a permission request asks a multiple-choice question instead. */
  isQuestion?(request: PermissionRequest): boolean
  /** The questions a form asks, as Comet asks them. An agent that gives this is offered forms. Undefined declines a form it cannot read. */
  readForm?(request: ElicitationRequest): FormQuestions | undefined
  /** Whether a permission request asks to run one of Comet's own tools, which Comet approves itself. */
  isCometTool?(request: PermissionRequest): boolean
  /**
   * Whether the agent's answer to a resume or a load says that the session does not exist. The thread then
   * starts a new session, so it must not match a failure that may pass, such as a file it could not read.
   */
  sessionGone?(error: RpcError, sessionId: string): boolean
  /** Whether a line the agent printed outside the protocol says it waits for a sign-in. */
  needsSignIn?(line: string): boolean
  /**
   * Reads what is needed to check, once a turn ends, the work the agent did since. An agent that reports
   * some failures as a normal end gives this, and the check finds them. It is read before each prompt. For
   * an agent with `background` work, it is also read when a prompt answers while that work goes on, and when
   * a turn ends, for a turn the agent may start next. `turn` is the check read earlier in the same turn, if
   * any, so the check can read the whole turn. The check runs unless the turn was stopped. Neither the read
   * nor the check may throw.
   */
  watchPrompt?(sessionId: string, turn?: PromptCheck): PromptCheck | undefined
  /** Set for an agent that may finish a reply and never answer its prompt. A prompt silent for too long then ends. */
  readonly silence?: PromptSilence
  /**
   * Set for an agent that goes on working after its prompt answers. It runs some calls past the prompt,
   * and replies by itself once they end. The turn then stays open until that work and its reply end.
   */
  readonly background?: BackgroundWork
  /** The agent asked for a sign-in, so the account is signed out. Answers what the turn says to the user. */
  signedOut(): string
  /**
   * The session's settings as the agent reported them, such as its models. `opened` marks a new
   * session's first report, before Comet changed anything, so its model is the account's default.
   */
  learn(options: readonly ConfigOption[], opened: boolean): void
  /** The modes a session listed, by the agent's ids, which the agent may offer only to some accounts. Read before `modeId`. */
  learnModes?(modes: readonly string[]): void
  /** The commands a session offers in its folder, which the agent sends once the session opens and again when they change. */
  learnCommands?(dir: string, commands: readonly AvailableCommand[]): void
}

/** A form's questions, and what the user's answers to them, by question, send back. */
export interface FormQuestions {
  readonly questions: readonly Question[]
  respond(answers: Readonly<Record<string, string>>): ElicitationResponse
}

/** What ends a prompt the agent went silent on. */
export interface PromptSilence {
  /** How long a prompt may be silent while the agent has nothing to wait for. */
  readonly limitMs: number
  /** Notes where a session stands before a prompt. The answer says whether the agent has finished its reply to it. Neither may throw. */
  watchReply(sessionId: string): () => boolean
}

/** What an agent that works past its prompt says about that work. */
export interface BackgroundWork {
  /** Whether a running call goes on after the prompt answers, so that the turn waits for it to end. */
  outlivesPrompt(call: ToolCall): boolean
  /** Whether an update ends a reply. A reply the agent starts by itself has no prompt to answer, so this ends it. */
  endsReply(update: SessionUpdate): boolean
  /**
   * Whether the agent has a reply queued that it has not started, such as for a second command that ended
   * while it replied to the first. The turn then waits for that reply, as long as an open reply may stay
   * quiet. It may not throw, and says no when it cannot tell.
   */
  pendingReply?(sessionId: string): boolean
  /** Whether a call starts subagents of the agent's own, which work on after the call ends. */
  startsChildren?(call: ToolCall): boolean
  /**
   * Whether a subagent the agent started still works. The agent says nothing when one ends, so a turn that
   * started one reads this until it says no. It may not throw, and says no when it cannot tell.
   */
  childrenAtWork?(sessionId: string): boolean
}

/**
 * Checks a turn once it ended. `stopReason` is how its prompt answered, and is absent for work the agent did
 * after its prompt. Undefined means the turn ends as its stop reason says.
 */
export type PromptCheck = (stopReason?: StopReason) => PromptFailure | undefined

/** Why a turn failed although the agent ended it as normal. */
export interface PromptFailure {
  /** What the turn says to the user. */
  readonly message: string
  /** Whether the text the agent is writing only repeats the error. The error item then takes its place. */
  readonly repeats?: (text: string) => boolean
  /** Set for an error that may pass. The turn then sends this prompt once, so the agent goes on, before it fails. */
  readonly resumeWith?: string
}
