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
    // The wide layout's card sits high in its column, so its list floats below it, unless the keyboard lifted the card.
    let listBelow: Bool
    @Environment(\.wideLayout) private var wide
    @State private var focused: Bool
    @State private var choosingModel = false

    init(store: CometStore, covered: Bool, listBelow: Bool = false, onBrowse: @escaping () -> Void, onModel: @escaping () -> Void, onSent: @escaping (String) -> Void) {
        self.store = store
        self.covered = covered
        self.listBelow = listBelow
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
        return TriggerList(store: store, project: project, agent: draft.choice.agent, commands: [.model], draft: message) { _ in openModel() }
    }

    private var openModel: ModelOpener {
        ModelOpener(wide: wide, popover: $choosingModel, sheet: onModel)
    }

    var body: some View {
        if let draft = store.newThread {
            let option = store.agent(draft.choice.agent, in: draft.project)?.model(draft.choice.model)
            GlassEffectContainer(spacing: 8) {
                VStack(spacing: 8) {
                    ComposerCard(
                        draft: message,
                        placeholder: "What should the agent do?",
                        agent: draft.choice.agent,
                        model: option?.name ?? draft.choice.model,
                        effort: draft.choice.shownEffort(of: option).map(ModelOption.effortLabel),
                        fast: draft.choice.isFast(of: option),
                        hint: triggers?.pickedSkill?.argumentHint,
                        canSend: store.canSendNewThread,
                        focused: $focused,
                        triggers: triggers,
                        onSend: { _ in send() },
                        openModel: openModel,
                        modelPopover: ModelSheet(newThread: draft, store: store, presentation: .popover),
                        onAttach: { photos in Task { await store.attachImages(photos, to: .newThread) } },
                        onRemoveImage: { store.removeImage($0, from: .newThread) }
                    ) {
                        HStack(spacing: 6) {
                            ProjectChip(
                                chosen: draft.project,
                                projects: store.newThreadProjects,
                                project: store.project,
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
                .floating(triggers, shown: focused, below: listBelow)
            }
            .padding(.horizontal, 10)
            .padding(.bottom, 8)
            .task(id: triggers?.fetchKey) { triggers?.fetch() }
            .onChange(of: covered) { _, covered in focused = !covered }
        }
    }

    private func send() {
        if let id = store.sendNewThread() { onSent(id) }
    }
}
