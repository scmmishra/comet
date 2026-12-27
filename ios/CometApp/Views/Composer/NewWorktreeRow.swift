import CometKit
import SwiftUI

// Above the message box of a thread that starts in a new worktree: that it will, after its message came back, or that
// the core makes the worktree now.
struct NewWorktreeRow: View {
    let state: NewWorktree
    let branch: String?
    let onKeepFolder: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            switch state {
            case .making:
                Spinner(size: .small)
                Text("Creating worktree…")
                    .cometFont(13.5, weight: .medium)
                    .foregroundStyle(CometTheme.fg2)
                Spacer(minLength: 0)
            case .chosen:
                Image(systemName: "square.on.square")
                    .cometFont(14, weight: .medium)
                    .foregroundStyle(CometTheme.fg3)
                VStack(alignment: .leading, spacing: 2) {
                    Text(branch.map { "New worktree from \($0)" } ?? "New worktree")
                        .cometFont(13.5, weight: .medium)
                        .foregroundStyle(CometTheme.fg2)
                    Text("Your message starts the thread in it.")
                        .cometFont(12)
                        .foregroundStyle(CometTheme.fg3)
                }
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
                Button(action: onKeepFolder) {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(CometTheme.fg3)
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel("Start in the Project’s Folder")
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 8)
        .frame(minHeight: 44)
        .cometGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}
