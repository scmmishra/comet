import CometKit
import SwiftUI

struct ScriptRow: View {
    let entry: CommandEntry
    var canSend: Bool = true
    let onRun: () -> Void
    let onStop: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(entry.name)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                status
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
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
            Text("Failed with exit code \(code)")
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
