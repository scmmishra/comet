import CometKit
import SwiftUI

// Where the user names something to install, with its button. The text stays until the Mac installed it.
struct SourceField<Item: Sendable & Equatable>: View {
    let label: String
    let prompt: String
    let list: ManagedList<Item>
    let enabled: Bool
    let install: (String) -> String?
    @State private var draft = SourceDraft()

    private var ready: Bool { enabled && draft.isReady && list.job == nil }

    var body: some View {
        HStack(spacing: 12) {
            TextField(label, text: $draft.text, prompt: Text(prompt).foregroundStyle(CometTheme.fg3))
                .cometFont(16)
                .keyboardType(.asciiCapable)
                .submitLabel(.done)
                .modifier(PlainTyping())
                .disabled(draft.isRunning)
                .onSubmit(submit)
            Button("Install", action: submit)
                .buttonStyle(MiniButtonStyle(primary: true))
                .disabled(!ready)
                .opacity(ready ? 1 : 0.45)
                .fixedSize()
        }
        .alignmentGuide(.listRowSeparatorLeading) { $0[.leading] }
        .onChange(of: list) { _, list in draft.follow(list) }
    }

    private func submit() {
        if ready { draft.sent(install(draft.text)) }
    }
}
