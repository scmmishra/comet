import CometKit
import SwiftUI

// A terminal of the tab. It opens what the terminal shows.
struct ShellRow: View {
    let shell: TerminalReference
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 12) {
                Text(shell.title)
                    .cometFont(16)
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right")
                    .cometFont(13, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
    }
}
