import CometKit
import SwiftUI

// A notice from the store above the bottom bar. An error stays longer, since it asks to be read, and a tap closes
// either kind. A screen leaves it out while a sheet covers it, so the time to read it starts once it shows.
struct NoticeToast: View {
    let notice: StoreNotice
    let onDismiss: (UUID) -> Void

    var body: some View {
        ToastView(kind: notice.kind, message: notice.message, detail: notice.detail)
            .padding(.horizontal, 20)
            .onTapGesture(perform: dismiss)
            .accessibilityAddTraits(.isButton)
            .accessibilityHint("Closes the message")
            .transition(.opacity.combined(with: .scale(scale: 0.96)))
            .task(id: notice.id) {
                guard (try? await Task.sleep(for: .seconds(notice.kind == .error ? 8 : 4))) != nil else { return }
                dismiss()
            }
    }

    private func dismiss() {
        withAnimation(.easeOut(duration: 0.2)) { onDismiss(notice.id) }
    }
}
