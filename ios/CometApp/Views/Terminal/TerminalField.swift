import CometKit
import SwiftUI

// Types a whole line into a terminal, or stops what runs in it. It sends no arrows or other keys, whose bytes depend on
// a mode the phone does not know.
struct TerminalField: View {
    let store: CometStore
    let terminalId: String
    @State private var line = ""
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 10) {
            TextField("Line", text: $line, prompt: Text("Type a line").foregroundStyle(CometTheme.fg3))
                .cometFont(15, design: .monospaced)
                // This keyboard types plain quotes, which a shell needs.
                .keyboardType(.asciiCapable)
                .modifier(PlainTyping())
                .submitLabel(.send)
                .focused($focused)
                .onSubmit {
                    send()
                    focused = true
                }
            Button("⌃C") { Task { await store.interruptTerminal(terminalId) } }
                .cometFont(15, weight: .semibold)
                .foregroundStyle(CometTheme.fg)
                .buttonStyle(.plain)
                .frame(minWidth: 40, minHeight: 34)
                .contentShape(Rectangle())
                .hoverEffect(.highlight)
                .accessibilityLabel("Control-C")
            // An empty line is Return alone, which a program that waits for one needs.
            SendButton(mode: .send, onSend: { _ in send() }, onStop: {})
        }
        .padding(.leading, 16)
        .padding(.trailing, 7)
        .padding(.vertical, 7)
        .cometGlass(in: RoundedRectangle(cornerRadius: 24, style: .continuous))
        .composerColumn()
        .padding(.bottom, 8)
    }

    private func send() {
        let sent = line
        Task {
            guard await store.typeInTerminal(terminalId, line: sent) else { return }
            // The user may have typed on meanwhile.
            if line.hasPrefix(sent) { line.removeFirst(sent.count) }
        }
    }
}
