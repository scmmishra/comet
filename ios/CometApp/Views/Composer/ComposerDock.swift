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
        VStack(spacing: 0) {
            // Outside the glass container, which would melt the slide's glass knob into the composer's glass.
            PermissionDock(agent: tab.agent, requests: session.pendingPermissions, canSend: store.canSend) { request, answer in
                store.answerPermission(tabId: tab.id, requestId: request.requestId, answer: answer)
                return store.session(for: tab.id).pendingPermission?.requestId != request.requestId
            }
            .id(tab.id)
            glass
        }
        .composerColumn()
        .padding(.top, 8)
        .padding(.bottom, 4)
        .task(id: triggers.fetchKey) { triggers.fetch() }
    }

    private var glass: some View {
        GlassEffectContainer(spacing: 8) {
            VStack(spacing: 8) {
                if let question = session.askedQuestion {
                    let questionDraft = Binding(
                        get: { store.questionDraft(for: question.requestId) },
                        set: { store.setQuestionDraft($0, for: question.requestId) }
                    )
                    QuestionCard(agent: tab.agent, questions: question.questions, draft: questionDraft, canSend: store.canSend) { answers in
                        store.answerQuestion(tabId: tab.id, requestId: question.requestId, answers: answers)
                    }
                    .id(question.requestId)
                }
                if let stop = session.stoppingState, stop.unresponsive {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle")
                            .cometFont(14, weight: .medium)
                            .foregroundStyle(CometTheme.amber)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Agent not responding to Stop")
                                .cometFont(13.5, weight: .semibold)
                                .foregroundStyle(CometTheme.fg)
                            Text("It may be short on memory. Force stop kills its processes.")
                                .cometFont(12)
                                .foregroundStyle(CometTheme.fg2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Button(stop.forcing ? "Force Stopping…" : "Force Stop") {
                            store.forceStop(tabId: tab.id)
                        }
                        .cometFont(13, weight: .semibold)
                        .foregroundStyle(stop.forcing || !store.canSend ? CometTheme.fg3 : CometTheme.red)
                        .buttonStyle(.plain)
                        .disabled(stop.forcing || !store.canSend)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .cometGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                }
                if let retry = session.retry {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Image(systemName: "arrow.clockwise")
                            .cometFont(12, weight: .medium)
                            .foregroundStyle(CometTheme.fg3)
                        Text(retry.title)
                            .cometFont(12.5, weight: .semibold)
                            .foregroundStyle(CometTheme.fg2)
                        Text(retry.detail)
                            .cometFont(12.5)
                            .foregroundStyle(CometTheme.fg3)
                            .lineLimit(2)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 14)
                }
                if session.queueHeld && !session.queued.isEmpty {
                    HStack(spacing: 8) {
                        Text("The queue is paused.")
                            .cometFont(13)
                            .foregroundStyle(CometTheme.fg2)
                        Spacer(minLength: 0)
                        Button("Resume") {
                            store.resumeQueue(tabId: tab.id)
                        }
                        .cometFont(13.5, weight: .semibold)
                        .foregroundStyle(store.canSend ? CometTheme.accent : CometTheme.fg3)
                        .buttonStyle(.plain)
                        .disabled(!store.canSend)
                        .hoverEffect(.highlight)
                    }
                    .padding(.horizontal, 14)
                }
                // However a message was queued, its row rises into place above the composer, and leaves faster.
                ForEach(session.queued) { message in
                    QueuedRow(
                        message: message,
                        canSend: store.canSend,
                        onSendNow: { store.sendQueued(tabId: tab.id, id: message.id) },
                        onEdit: !store.canSend || message.task ? nil : {
                            store.editQueued(tabId: tab.id, message: message)
                            focused = true
                        },
                        onRemove: { store.removeQueued(tabId: tab.id, id: message.id) }
                    )
                    .transition(.asymmetric(
                        insertion: .offset(y: 8).combined(with: .opacity).animation(Self.rowIn),
                        removal: .opacity.animation(Self.rowOut)
                    ))
                }
                if let notice = store.branchNotice(for: tab) {
                    BranchNoticeRow(store: store, tabId: tab.id, notice: notice).id(tab.id)
                }
                if let state = store.newWorktree(for: tab.id) {
                    NewWorktreeRow(state: state, branch: store.branch(ofProject: tab.project)) { store.keepProjectFolder(tabId: tab.id) }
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
                    sendsBlank: store.canSendDraft(tabId: tab.id),
                    focused: $focused,
                    triggers: triggers,
                    onSend: { store.sendDraft(tabId: tab.id, followUp: $0) },
                    onStop: { store.interrupt(tabId: tab.id) },
                    onRecall: { store.recallPrompt(tabId: tab.id, back: $0) },
                    onEscape: { store.pressEscape(tabId: tab.id) },
                    openModel: openModel,
                    modelPopover: ModelSheet(store: store, tab: tab, presentation: .popover),
                    onAttach: { photos in Task { await store.attachImages(photos, to: .thread(tab.id)) } },
                    onRemoveImage: { store.removeImage($0, from: .thread(tab.id)) }
                ) {
                    let comments = store.comments(tabId: tab.id)
                    if !comments.isEmpty {
                        DraftComments(comments: comments) { store.removeComment($0, tabId: tab.id) }
                    }
                }
            }
            .animation(Self.rowIn, value: session.queued.map(\.id))
        }
    }
}
