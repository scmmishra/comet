import CometKit
import SwiftUI

// The new-thread screen: a composer card over the dimmed list. The project and the model are chips on the card, and
// Send starts the thread.
struct NewThreadCard: View {
    @Bindable var store: CometStore
    // A sheet over the card takes the keyboard away, and gives it back when it closes.
    let covered: Bool
    let onBrowse: () -> Void
    let onModel: () -> Void
    let onSent: (String) -> Void
    @State private var focused: Bool

    init(store: CometStore, covered: Bool, onBrowse: @escaping () -> Void, onModel: @escaping () -> Void, onSent: @escaping (String) -> Void) {
        self.store = store
        self.covered = covered
        self.onBrowse = onBrowse
        self.onModel = onModel
        self.onSent = onSent
        _focused = State(initialValue: !covered)
    }

    private var message: Binding<ComposerDraft> {
        Binding(get: { store.newThread?.message ?? ComposerDraft() }, set: { store.editNewThread($0) })
    }

    // `/clear` has no thread to clear yet.
    private var triggers: TriggerList? {
        guard let draft = store.newThread, let project = draft.project else { return nil }
        return TriggerList(store: store, project: project, agent: draft.choice.agent, commands: [.model], draft: message) { _ in onModel() }
    }

    var body: some View {
        if let draft = store.newThread {
            let option = store.agent(draft.choice.agent)?.model(draft.choice.model)
            GlassEffectContainer(spacing: 8) {
                VStack(spacing: 8) {
                    if focused {
                        triggers
                    }
                    ComposerCard(
                        draft: message,
                        placeholder: "What should the agent do?",
                        agent: draft.choice.agent,
                        model: option?.name ?? draft.choice.model,
                        effort: draft.choice.shownEffort(of: option).map(ModelOption.effortLabel),
                        hint: triggers?.pickedSkill?.argumentHint,
                        canSend: store.canSendNewThread,
                        focused: $focused,
                        onReturn: { triggers?.pickFirst() ?? false },
                        onSend: send,
                        onModel: onModel,
                        onAttach: { photos in Task { await store.attachImages(photos, to: .newThread) } },
                        onRemoveImage: { store.removeImage($0, from: .newThread) }
                    ) {
                        HStack(spacing: 6) {
                            ProjectChip(
                                chosen: draft.project,
                                projects: store.newThreadProjects,
                                detail: store.displayPath,
                                onPick: store.chooseNewThreadProject,
                                onBrowse: onBrowse
                            )
                            if let branch = draft.project.flatMap(store.branch(ofProject:)) {
                                ContextPill(systemImage: "arrow.triangle.branch", text: branch)
                                    .accessibilityLabel("Branch, \(branch)")
                            }
                        }
                        .padding(.leading, -6)
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 8)
            .task(id: draft.message.trigger) { triggers?.fetch() }
            .onChange(of: covered) { _, covered in focused = !covered }
        }
    }

    private func send() {
        if let id = store.sendNewThread() { onSent(id) }
    }
}
