import CometKit
import SwiftUI

// Everything that sits above the thread's bottom edge: a request from the agent, queued messages and the composer, with
// the list a trigger opens floating over the thread above them.
struct ComposerDock: View {
    private static let rowIn = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.2)
    private static let rowOut = Animation.easeOut(duration: 0.15)

    @Bindable var store: CometStore
    let tab: TabInfo
    @Binding var focused: Bool
    let onOpenModel: () -> Void

    private var session: TabSessionState { store.session(for: tab.id) }
    private var draft: Binding<ComposerDraft> {
        Binding(get: { store.drafts[tab.id] ?? ComposerDraft() }, set: { store.drafts[tab.id] = $0 })
    }
    private var triggers: TriggerList {
        TriggerList(store: store, project: tab.project, agent: tab.agent, commands: CometCommand.allCases, draft: draft) { command in
            switch command {
            case .model: onOpenModel()
            case .clear: store.clearThread(tabId: tab.id)
            }
        }
    }

    var body: some View {
        GlassEffectContainer(spacing: 8) {
            VStack(spacing: 8) {
                if let permission = session.pendingPermission {
                    PermissionCard(agent: tab.agent, kind: permission.kind, tool: permission.tool, detail: permission.detail, reason: permission.reason, allowSession: permission.allowSession) { answer in
                        store.answerPermission(tabId: tab.id, requestId: permission.requestId, answer: answer)
                    }
                } else if let question = session.pendingQuestion {
                    QuestionCard(agent: tab.agent, questions: question.questions) { answers in
                        store.answerQuestion(tabId: tab.id, requestId: question.requestId, answers: answers)
                    }
                    .id(question.requestId)
                }
                // However a message was queued, its row rises into place above the composer, and leaves faster.
                ForEach(session.queued) { message in
                    QueuedRow(message: message) {
                        store.sendQueued(tabId: tab.id, id: message.id)
                    } onRemove: {
                        store.removeQueued(tabId: tab.id, id: message.id)
                    }
                    .transition(.asymmetric(
                        insertion: .offset(y: 8).combined(with: .opacity).animation(Self.rowIn),
                        removal: .opacity.animation(Self.rowOut)
                    ))
                }
                ComposerCard(
                    draft: draft,
                    placeholder: "Message \(tab.agent.displayName)",
                    agent: tab.agent,
                    model: store.modelLabel(for: tab).name,
                    effort: store.modelLabel(for: tab).effort,
                    hint: triggers.pickedSkill?.argumentHint,
                    busy: session.busy,
                    followUp: store.followUpChoice(tabId: tab.id),
                    focused: $focused,
                    onReturn: triggers.pickFirst,
                    onSend: { store.sendDraft(tabId: tab.id, followUp: $0) },
                    onStop: { store.interrupt(tabId: tab.id) },
                    onModel: onOpenModel,
                    onAttach: { photos in Task { await store.attachImages(photos, to: .thread(tab.id)) } },
                    onRemoveImage: { store.removeImage($0, from: .thread(tab.id)) }
                )
            }
            // A list belongs to the typing. It closes with the keyboard, and the text stays.
            .floatingAbove(triggers, shown: focused)
            .animation(Self.rowIn, value: session.queued.map(\.id))
        }
        .padding(.horizontal, 10)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .task(id: draft.wrappedValue.trigger) { triggers.fetch() }
    }
}
