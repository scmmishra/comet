import CometKit
import SwiftUI

struct SubagentFacts: View {
    let store: CometStore
    let tab: TabInfo
    let subagent: Subagent
    let onOpen: (String) -> Void

    var body: some View {
        SheetGroup {
            SheetRow("Agent") {
                HStack(spacing: 6) {
                    let agent = subagent.mark(in: tab)
                    AgentGlyph(agent: agent, size: 14)
                        .foregroundStyle(agent?.tint ?? CometTheme.fg)
                    Text(store.runsOn(subagent, in: tab))
                        .minimumScaleFactor(0.8)
                }
            }
            SheetDivider()
            if let parent = subagent.parentId.flatMap(store.session(for: tab.id).subagent) {
                Button { onOpen(parent.id) } label: {
                    SheetRow("Started by") {
                        HStack(spacing: 6) {
                            Text(parent.description.oneLine)
                            Image(systemName: "chevron.right")
                                .cometFont(13, weight: .semibold)
                                .foregroundStyle(CometTheme.fg3)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
            } else {
                SheetRow("Started by") { Text("This thread") }
            }
            SheetDivider()
            SheetRow("Status") { SubagentStatus(subagent: subagent, failed: CometTheme.red) }
            if subagent.toolUses > 0 {
                SheetDivider()
                SheetRow("Tool uses") { Text(subagent.toolUses.formatted()) }
            }
            if let role = subagent.role {
                SheetDivider()
                SheetRow("Role") { Text(role.prefix(1).uppercased() + role.dropFirst()) }
            }
            // They differ at their ends.
            if let dir = subagent.dir {
                SheetDivider()
                SheetRow("Worktree") { Text(store.displayPath(dir)).truncationMode(.middle) }
            }
            if let branch = subagent.branch {
                SheetDivider()
                SheetRow("Branch") { Text(branch).truncationMode(.middle) }
            }
        }
    }
}

// What it was asked to do. A tap shows the lines past the third.
struct SubagentTask: View {
    private static let lines = 3

    let prompt: String
    @Binding var whole: Bool
    @State private var long = false

    var body: some View {
        if long {
            Button { whole.toggle() } label: { box }
                .buttonStyle(.plain)
        } else {
            box
        }
    }

    private var box: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(prompt)
                .lineLimit(whole ? nil : Self.lines)
                .background {
                    ViewThatFits(in: .vertical) {
                        Text(prompt).hidden()
                        Color.clear.onAppear { long = true }
                    }
                }
                .cometFont(14)
                .foregroundStyle(CometTheme.fg2)
            if long {
                Text(whole ? "Show less" : "Show all")
                    .cometFont(13)
                    .foregroundStyle(CometTheme.accent)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(CometTheme.fill, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .contentShape(Rectangle())
    }
}
