import CometKit
import PhotosUI
import SwiftUI

struct ComposerCard<Context: View>: View {
    @Binding var draft: ComposerDraft
    let placeholder: String
    let agent: AgentId
    let model: String
    let effort: String?
    let hint: String?
    var busy = false
    var followUp: FollowUpChoice?
    var canSend = true
    var focused: Binding<Bool>?
    let onReturn: () -> Bool
    let onSend: (FollowUp?) -> Void
    var onStop: () -> Void = {}
    let onModel: () -> Void
    let onAttach: ([Data]) -> Void
    let onRemoveImage: (UUID) -> Void
    @ViewBuilder var context: Context

    @State private var choosingPhotos = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var takingPhoto = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            context
            if !draft.images.isEmpty {
                DraftImages(images: draft.images, onRemove: onRemoveImage)
            }
            MessageField(draft: $draft, placeholder: placeholder, hint: hint, focused: focused, onReturn: onReturn, onPasteImages: onAttach)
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
                }
                .accessibilityLabel("Add")
                ModelChip(agent: agent, model: model, effort: effort, action: onModel)
                Spacer(minLength: 0)
                SendButton(mode: sendMode, followUp: followUp, onSend: onSend, onStop: onStop)
            }
            .padding(.leading, -8)
        }
        .padding(.top, 12)
        .padding(.leading, 16)
        .padding(.trailing, 10)
        .padding(.bottom, 8)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 26, style: .continuous))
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

    private var sendMode: SendButton.Mode {
        if draft.hasContent { return canSend ? .send : .empty }
        return busy ? .stop : .empty
    }
}

extension ComposerCard where Context == EmptyView {
    init(
        draft: Binding<ComposerDraft>, placeholder: String, agent: AgentId, model: String, effort: String?, hint: String?, busy: Bool, followUp: FollowUpChoice?,
        focused: Binding<Bool>, onReturn: @escaping () -> Bool, onSend: @escaping (FollowUp?) -> Void, onStop: @escaping () -> Void, onModel: @escaping () -> Void,
        onAttach: @escaping ([Data]) -> Void, onRemoveImage: @escaping (UUID) -> Void
    ) {
        self.init(
            draft: draft, placeholder: placeholder, agent: agent, model: model, effort: effort, hint: hint, busy: busy, followUp: followUp, focused: focused,
            onReturn: onReturn, onSend: onSend, onStop: onStop, onModel: onModel, onAttach: onAttach, onRemoveImage: onRemoveImage
        ) {
            EmptyView()
        }
    }
}
