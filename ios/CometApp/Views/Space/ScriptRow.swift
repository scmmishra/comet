import CometKit
import SwiftUI

struct ScriptRow: View {
    let entry: CommandEntry
    var canSend: Bool = true
    // Nil with a core that cannot say what a command printed.
    var onOutput: ((TerminalReference) -> Void)?
    let onRun: () -> Void
    let onStop: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            output
            Button(action: running ? onStop : onRun) {
                Image(systemName: running ? "stop.fill" : "play.fill")
                    .font(.system(size: running ? 12 : 13, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                    .frame(width: 32, height: 32)
                    .background(CometTheme.fill2, in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.45)
            .hoverEffect(.highlight)
            .accessibilityLabel("\(running ? "Stop" : "Run") \(entry.name)")
        }
        .padding(.leading, 16)
        .padding(.trailing, 12)
        .padding(.vertical, 9)
        .frame(minHeight: 58)
    }

    private var running: Bool { entry.run == .running }

    // A group's row asks which of its commands to show.
    @ViewBuilder private var output: some View {
        if let onOutput, let first = entry.outputs.first {
            if entry.outputs.count == 1 {
                Button { onOutput(first) } label: { words }
                    .buttonStyle(.plain)
                    .hoverEffect(.highlight)
                    .accessibilityHint("Shows the output")
            } else {
                Menu {
                    Section("Output") {
                        ForEach(entry.outputs) { output in
                            Button(output.title) { onOutput(output) }
                        }
                    }
                } label: { words }
                    .buttonStyle(.plain)
                    .accessibilityHint("Chooses a command to show its output")
            }
        } else {
            words
        }
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(entry.name)
                .cometFont(16)
                .foregroundStyle(CometTheme.fg)
            status
                .lineLimit(1)
        }
        .multilineTextAlignment(.leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var status: some View {
        switch entry.run {
        case .running:
            HStack(spacing: 6) {
                Spinner(size: .small)
                Text("Running")
            }
            .cometFont(13)
            .foregroundStyle(CometTheme.accent)
        case .failed(let code):
            Text("Failed with exit code \(code)\(onOutput == nil || entry.outputs.isEmpty ? "" : " · Show output")")
                .cometFont(13)
                .foregroundStyle(CometTheme.red)
        case .idle, .exited:
            Text(entry.commandLine)
                .cometFont(12.5, design: .monospaced)
                .foregroundStyle(CometTheme.fg2)
                .truncationMode(.middle)
        }
    }
}
