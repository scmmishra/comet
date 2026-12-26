/** `told` hears true when the message goes to the agent, and false if the driver then hands it back unread. */
export interface Receipted { readonly told?: ((reached: boolean) => void) | undefined }

/** The one place that says whether a message reached the agent. A driver hands a message back by its prompt. */
export class Receipts<M extends Receipted> {
  private readonly sent = new Map<string, M>()

  deliver(prompt: string, message: M, send: () => void) {
    if (!message.told) return send()
    // The driver may hand the message back before `send` returns.
    this.sent.set(prompt, message)
    message.told(true)
    try { send() } catch (error) { this.returned(prompt); throw error }
  }
  returned(prompt: string): M | undefined {
    const message = this.sent.get(prompt)
    this.sent.delete(prompt)
    message?.told?.(false)
    return message
  }
}
