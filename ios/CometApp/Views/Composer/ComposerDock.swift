import CometKit
import SwiftUI

// Everything that sits above the thread's bottom edge: a request from the agent, queued messages and the composer. The
// thread draws the list a trigger opens, `triggers`, over itself just above the dock.
struct ComposerDock: View {
    private static let rowIn = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.2)
    private static let rowOut = Animation.easeOut(duration: 0.15)

    @Bindable var store: CometStore
    let tab: TabInfo
    @Binding var focused: Bool
    let openModel: ModelOpener

    private var session: TabSessionState { store.session(for: tab.id) }
    private var draft: Binding<ComposerDraft> {
        Binding(get: { store.drafts[tab.id] ?? ComposerDraft() }, set: { store.drafts[tab.id] = $0 })
    }
    var triggers: TriggerList {
        TriggerList(store: store, project: tab.project, agent: tab.agent, commands: CometCommand.allCases, draft: draft) { command in
            switch command {
            case .model: openModel()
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
                    fast: store.isFast(for: tab),
                    hint: triggers.pickedSkill?.argumentHint,
                    canStop: session.canStop,
                    followUp: store.followUpChoice(tabId: tab.id),
                    canSend: store.canSend,
                    focused: $focused,
                    triggers: triggers,
                    onSend: { store.sendDraft(tabId: tab.id, followUp: $0) },
                    onStop: { store.interrupt(tabId: tab.id) },
                    openModel: openModel,
                    modelPopover: ModelSheet(store: store, tab: tab, presentation: .popover),
                    onAttach: { photos in Task { await store.attachImages(photos, to: .thread(tab.id)) } },
                    onRemoveImage: { store.removeImage($0, from: .thread(tab.id)) }
                )
            }
            .animation(Self.rowIn, value: session.queued.map(\.id))
        }
        .composerColumn()
        .padding(.top, 8)
        .padding(.bottom, 4)
        .task(id: draft.wrappedValue.trigger) { triggers.fetch() }
    }
}
