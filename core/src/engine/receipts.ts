/** `told` hears true once the turn that carried the message to the agent is over. */
export interface Receipted { readonly told?: ((reached: boolean) => void) | undefined }

/** The one place that says whether a message reached the agent. A driver hands a message back by its prompt, until the turn it went into ends. */
export class Receipts<M extends Receipted> {
  // Oldest first for each prompt, since one turn can take the same prompt twice.
  private readonly pending = new Map<string, M[]>()
  private readonly lost = new WeakSet<M>()
  private sending?: M

  deliver(prompt: string, message: M, send: () => void) {
    if (!message.told) return send()
    // The driver may hand the message back before `send` returns.
    this.pending.set(prompt, [...(this.pending.get(prompt) ?? []), message])
    this.sending = message
    try { send() } catch (error) { this.keep(prompt, (other) => other !== message); throw error } finally { this.sending = undefined }
  }
  returned(prompt: string): M | undefined {
    const message = this.pending.get(prompt)?.[0]
    this.keep(prompt, (other) => other !== message)
    return message
  }
  /** The turn is over, so the agent has read what it did not hand back. */
  settle() {
    for (const [prompt, messages] of [...this.pending]) {
      // Antigravity ends a turn that only waits as it takes a steer, which then starts the next turn.
      this.keep(prompt, (message) => message === this.sending)
      for (const message of messages) if (message !== this.sending && !this.lost.has(message)) message.told!(true)
    }
  }
  /** The agent's process went away, so nothing says that it read the messages. The driver may still hand them back. */
  lose() { for (const messages of this.pending.values()) for (const message of messages) this.lost.add(message) }
  /** The session went away before its turn ended, so nothing says that the agent read the messages. */
  clear() { this.pending.clear() }

  private keep(prompt: string, stays: (message: M) => boolean) {
    const left = this.pending.get(prompt)?.filter(stays)
    if (left?.length) this.pending.set(prompt, left); else this.pending.delete(prompt)
  }
}
