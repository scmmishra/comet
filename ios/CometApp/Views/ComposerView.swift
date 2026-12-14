import CometKit
import SwiftUI

struct ComposerView: View {
    @Environment(\.colorScheme) private var scheme
    @Bindable var store: CometStore
    let tabId: String
    let tab: TabInfo?
    let session: TabSessionState
    @Binding var text: String

    @FocusState private var focused: Bool

    var body: some View {
        VStack(spacing: 8) {
            if !session.queued.isEmpty {
                queuedStrip
            }

            GlassEffectContainer(spacing: 8) {
                HStack(alignment: .bottom, spacing: 8) {
                    TextField("Message", text: $text, axis: .vertical)
                        .lineLimit(1...5)
                        .font(.system(size: 15))
                        .foregroundStyle(CometTheme.fg(scheme))
                        .focused($focused)
                        .padding(.leading, 14)
                        .padding(.vertical, 11)
                        .submitLabel(.send)
                        .onSubmit(submitMessage)

                    if let tab {
                        Menu {
                            ForEach(PermissionMode.allCases) { mode in
                                Button {
                                    store.updateTabSettings(tabId: tabId, permissionMode: mode)
                                } label: {
                                    Label(mode.displayName, systemImage: tab.permissionMode == mode ? "checkmark" : "")
                                }
                            }
                        } label: {
                            HStack(spacing: 5) {
                                AgentGlyph(agent: tab.agent, size: 13)
                                    .foregroundStyle(tab.agent == .claude ? CometTheme.claude : CometTheme.fg2(scheme))
                                Text(tab.permissionMode.displayName)
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(CometTheme.fg2(scheme))
                            }
                            .padding(.horizontal, 6)
                            .frame(height: 36)
                        }
                    }

                    actionButton
                        .padding(.trailing, 5)
                        .padding(.bottom, 5)
                }
                .glassEffect(.regular.interactive(), in: .capsule)
            }
            .padding(.horizontal, 14)
        }
        .padding(.top, 18)
        .padding(.bottom, 10)
        .background(
            LinearGradient(
                colors: [CometTheme.ground(scheme).opacity(0), CometTheme.ground(scheme).opacity(0.92), CometTheme.ground(scheme)],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
        )
    }

    @ViewBuilder
    private var actionButton: some View {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if session.busy && trimmed.isEmpty {
            Button {
                store.interrupt(tabId: tabId)
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(scheme == .dark ? Color(hex: 0x08090A) : .white)
                    .frame(width: 36, height: 36)
                    .background(CometTheme.fg(scheme), in: Circle())
            }
            .buttonStyle(.plain)
        } else {
            Button(action: submitMessage) {
                Image(systemName: "arrow.up")
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(scheme == .dark ? Color(hex: 0x08090A) : .white)
                    .frame(width: 36, height: 36)
                    .background(trimmed.isEmpty ? CometTheme.fg3(scheme).opacity(0.45) : CometTheme.fg(scheme), in: Circle())
            }
            .disabled(trimmed.isEmpty)
            .buttonStyle(.plain)
        }
    }

    private var queuedStrip: some View {
        VStack(spacing: 6) {
            ForEach(session.queued.prefix(2)) { q in
                HStack(spacing: 8) {
                    Text(q.text)
                        .font(.system(size: 12.5))
                        .foregroundStyle(CometTheme.fg2(scheme))
                        .lineLimit(1)
                    Spacer()
                    Button("Send now") {
                        store.sendQueued(tabId: tabId, id: q.id)
                    }
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(CometTheme.cometBlue)
                    .buttonStyle(.plain)

                    Button {
                        store.removeQueued(tabId: tabId, id: q.id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 11))
                            .foregroundStyle(CometTheme.fg3(scheme))
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(CometTheme.card(scheme), in: RoundedRectangle(cornerRadius: 12))
            }
        }
        .padding(.horizontal, 16)
    }

    private func submitMessage() {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        text = ""
        store.sendMessage(tabId: tabId, text: trimmed)
    }
}
