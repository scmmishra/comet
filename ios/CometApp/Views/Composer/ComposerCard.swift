import CometKit
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

// Opens the model choices: in a popover on the chip in the wide layout, in a sheet on the phone. The chip and `/model`
// both open them here.
struct ModelOpener {
    let wide: Bool
    let popover: Binding<Bool>
    let sheet: () -> Void

    func callAsFunction() {
        if wide { popover.wrappedValue = true } else { sheet() }
    }
}

// What the Composer menu's Send and Queue or Steer do while the composer has the keyboard. Nil turns an item off. The
// actions compare by what they would send, so the menus update only when an item turns on or off.
struct ComposerActions: Equatable {
    let send: (() -> Void)?
    let sendOther: (() -> Void)?
    let other: FollowUp?

    static func == (a: ComposerActions, b: ComposerActions) -> Bool {
        (a.send == nil) == (b.send == nil) && a.other == b.other
    }
}

extension FocusedValues {
    @Entry var composer: ComposerActions?
}

struct ComposerCard<Context: View>: View {
    @Binding var draft: ComposerDraft
    let placeholder: String
    let agent: AgentId
    let model: String
    let effort: String?
    var fast = false
    let hint: String?
    var canStop = false
    var followUp: FollowUpChoice?
    var canSend = true
    var focused: Binding<Bool>?
    let triggers: TriggerList?
    let onSend: (FollowUp?) -> Void
    var onStop: () -> Void = {}
    // Up, Down and Escape with no list open. True takes the key.
    var onRecall: (_ back: Bool) -> Bool = { _ in false }
    var onEscape: () -> Bool = { false }
    let openModel: ModelOpener
    let modelPopover: ModelSheet
    let onAttach: ([Data]) -> Void
    let onRemoveImage: (UUID) -> Void
    @ViewBuilder var context: Context

    @State private var choosingPhotos = false
    @State private var dropTargeted = false
    @State private var field = ComposerField()
    @State private var picked: [PhotosPickerItem] = []
    @State private var takingPhoto = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            context
            if !draft.images.isEmpty {
                DraftImages(images: draft.images, onRemove: onRemoveImage)
            }
            MessageField(
                draft: $draft, placeholder: placeholder, hint: hint, focused: focused, onReturn: { triggers?.pickSelected() ?? false },
                onKey: key, onPasteImages: onAttach, field: field
            )
                .padding(.trailing, 6)
            HStack(spacing: 4) {
                Menu {
                    Button("Photo Library", systemImage: "photo.on.rectangle") { choosingPhotos = true }
                    if CameraPicker.isAvailable {
                        Button("Take Photo", systemImage: "camera") { takingPhoto = true }
                    }
                    Divider()
                    Button("Mention a File", systemImage: "at") { start { draft.startMention() } }
                    Button("Use a Skill", systemImage: "slash.circle") { start { draft.startCommand() } }
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 19, weight: .medium))
                        .foregroundStyle(CometTheme.fg2)
                        .frame(width: 34, height: 34)
                        .contentShape(Circle())
                        .hoverEffect(.highlight)
                }
                .accessibilityLabel("Add")
                ModelChip(agent: agent, model: model, effort: effort, fast: fast) { openModel() }
                    .popover(isPresented: openModel.popover) { modelPopover.popoverSurface() }
                    #if DEBUG
                    .task { if openModel.wide, DebugScene.current?.opensModelPopover == true { openModel() } }
                    #endif
                Spacer(minLength: 0)
                SendButton(mode: sendMode, followUp: followUp, onSend: onSend, onStop: onStop)
            }
            .padding(.leading, -8)
        }
        .padding(.top, 12)
        .padding(.leading, 16)
        .padding(.trailing, 10)
        .padding(.bottom, 8)
        .cometGlass(in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay {
            if dropTargeted {
                RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(CometTheme.accent, lineWidth: 2)
            }
        }
        // Takes only images, so text dropped on the field stays with the field.
        .onDrop(of: [.image], isTargeted: $dropTargeted, perform: drop)
        .focusedSceneValue(\.composer, focused?.wrappedValue == true ? actions : nil)
        .photosPicker(isPresented: $choosingPhotos, selection: $picked, maxSelectionCount: 0, matching: .images)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            picked = []
            Task {
                var photos: [Data] = []
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self) { photos.append(data) }
                }
                onAttach(photos)
            }
        }
        .fullScreenCover(isPresented: $takingPhoto) {
            CameraPicker { onAttach([$0]) }
                .ignoresSafeArea()
        }
    }

    // The list a trigger opens shows only while the field has the keyboard.
    private func start(_ trigger: () -> Void) {
        trigger()
        focused?.wrappedValue = true
    }

    private func key(_ key: ComposerKey, composing: Bool, selecting: Bool) -> Bool {
        guard let action = ComposerKeys.action(for: key, listOpen: triggers?.isOpen == true, composing: composing, selecting: selecting) else { return false }
        switch action {
        case .pick: if triggers?.pickSelected() != true { send() }
        case .move(let step): triggers?.move(by: step)
        case .closeList: triggers?.close()
        case .send: send()
        case .recall(let back): return onRecall(back)
        case .stop: return onEscape()
        }
        return true
    }

    private func send() {
        if sendMode == .send { onSend(nil) }
    }

    // Send runs what a hardware Return does in the field, in case the menu hears the key first. Only one of the two
    // hears a press.
    private var actions: ComposerActions {
        let other = sendMode == .send ? followUp?.other : nil
        let returns = sendMode == .send || triggers?.isOpen == true
        return ComposerActions(send: returns ? { field.pressReturn() } : nil, sendOther: other.map { other in { onSend(other) } }, other: other)
    }

    // A drop reads its images as a paste does, so the same types, limits and errors apply.
    private func drop(_ providers: [NSItemProvider]) -> Bool {
        let images = PasteContent(items: providers.map(\.registeredTypeIdentifiers)).images
        guard !images.isEmpty else { return false }
        let dropped = DroppedImages(count: images.count, onLoaded: onAttach)
        for (index, image) in images.enumerated() {
            _ = providers[image.item].loadDataRepresentation(forTypeIdentifier: image.type) { data, _ in
                Task { @MainActor in dropped.load(data, at: index) }
            }
        }
        return true
    }

    private var sendMode: SendButton.Mode {
        if draft.hasContent { return canSend ? .send : .empty }
        return canStop ? .stop : .empty
    }
}

extension ComposerCard where Context == EmptyView {
    init(
        draft: Binding<ComposerDraft>, placeholder: String, agent: AgentId, model: String, effort: String?, fast: Bool = false, hint: String?, canStop: Bool, followUp: FollowUpChoice?,
        canSend: Bool = true, focused: Binding<Bool>, triggers: TriggerList?, onSend: @escaping (FollowUp?) -> Void, onStop: @escaping () -> Void, onRecall: @escaping (_ back: Bool) -> Bool,
        onEscape: @escaping () -> Bool,
        openModel: ModelOpener,
        modelPopover: ModelSheet, onAttach: @escaping ([Data]) -> Void, onRemoveImage: @escaping (UUID) -> Void
    ) {
        self.init(
            draft: draft, placeholder: placeholder, agent: agent, model: model, effort: effort, fast: fast, hint: hint, canStop: canStop, followUp: followUp, canSend: canSend, focused: focused,
            triggers: triggers, onSend: onSend, onStop: onStop, onRecall: onRecall, onEscape: onEscape, openModel: openModel, modelPopover: modelPopover, onAttach: onAttach, onRemoveImage: onRemoveImage
        ) {
            EmptyView()
        }
    }
}

// Collects a drop's images, which load one by one off the main thread, and hands them on in their order.
@MainActor
private final class DroppedImages {
    private var loaded: [Data?]
    private var waiting: Int
    private let onLoaded: ([Data]) -> Void

    init(count: Int, onLoaded: @escaping ([Data]) -> Void) {
        loaded = Array(repeating: nil, count: count)
        waiting = count
        self.onLoaded = onLoaded
    }

    func load(_ data: Data?, at index: Int) {
        loaded[index] = data
        waiting -= 1
        if waiting == 0 { onLoaded(loaded.compactMap(\.self)) }
    }
}
