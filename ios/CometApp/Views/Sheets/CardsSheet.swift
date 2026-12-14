import CometKit
import SwiftUI

struct CardsSheet: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Bindable var store: CometStore
    let tab: TabInfo

    private var space: Space? { store.spaces[tab.project] }
    private var session: TabSessionState { store.session(for: tab.id) }

    var body: some View {
        ScrollView {
            VStack(spacing: 14) {
                VStack(spacing: 0) {
                    row(label: "Folder", value: space?.root ?? tab.project)
                    Divider().padding(.horizontal, 14)
                    row(
                        label: "Branch",
                        value: branchSummary
                    )
                    if let changes = space?.changes {
                        Divider().padding(.horizontal, 14)
                        HStack {
                            Text("Changes")
                                .font(.system(size: 13.5))
                                .foregroundStyle(CometTheme.fg2(scheme))
                            Spacer()
                            HStack(spacing: 6) {
                                Text("\(changes.files) files")
                                    .foregroundStyle(CometTheme.fg2(scheme))
                                Text("+\(changes.additions)")
                                    .foregroundStyle(CometTheme.green)
                                Text("-\(changes.deletions)")
                                    .foregroundStyle(CometTheme.red)
                            }
                            .font(.system(size: 12.5, design: .monospaced))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                    }
                    if let pr = space?.pr {
                        Divider().padding(.horizontal, 14)
                        HStack {
                            Text("PR #\(pr.number)")
                                .font(.system(size: 13.5))
                                .foregroundStyle(CometTheme.fg2(scheme))
                            Spacer()
                            Text(pr.draft ? "Draft" : pr.state.capitalized)
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(CometTheme.blue)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(CometTheme.blue.opacity(0.15), in: RoundedRectangle(cornerRadius: 6))
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 12)
                    }
                }
                .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 18))

                VStack(spacing: 0) {
                    row(label: "Agent", value: tab.agent.displayName)
                    Divider().padding(.horizontal, 14)
                    row(label: "Mode", value: tab.permissionMode.displayName)
                    if let ctx = session.context {
                        Divider().padding(.horizontal, 14)
                        row(label: "Context", value: "\(Int(ctx.percent.rounded()))%")
                    }
                }
                .background(CometTheme.raised(scheme), in: RoundedRectangle(cornerRadius: 18))

                Button(role: .destructive) {
                    store.clearThread(tabId: tab.id)
                    dismiss()
                } label: {
                    Text("Clear Thread")
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(CometTheme.red)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(CometTheme.raised(scheme), in: Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 20)
            .padding(.top, 24)
            .padding(.bottom, 28)
        }
        .background(CometTheme.card(scheme).ignoresSafeArea())
    }

    private var branchSummary: String {
        let base = store.branchFor(tab: tab) ?? "—"
        if let up = space?.upstream {
            var parts = [base]
            if up.ahead > 0 { parts.append("↑\(up.ahead)") }
            if up.behind > 0 { parts.append("↓\(up.behind)") }
            return parts.joined(separator: " ")
        }
        return base
    }

    private func row(label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 13.5))
                .foregroundStyle(CometTheme.fg2(scheme))
            Spacer()
            Text(value)
                .font(.system(size: 12.5, design: .monospaced))
                .foregroundStyle(CometTheme.fg(scheme))
                .lineLimit(1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }
}
