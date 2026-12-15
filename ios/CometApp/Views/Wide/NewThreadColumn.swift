import CometKit
import SwiftUI

// The new thread in the column beside the sidebar. The card sits high, as the iPad mock places it. The on-screen
// keyboard lifts it to sit just above the keyboard.
struct NewThreadColumn: View {
    private static let width: CGFloat = 668
    private static let top: CGFloat = 126
    private static let titleGap: CGFloat = 18
    // A bottom inset taller than this is the on-screen keyboard. A hardware keyboard leaves only its shortcuts bar.
    private nonisolated static let keyboardInset: CGFloat = 120

    @Bindable var store: CometStore
    let covered: Bool
    let leading: ThreadHeader.Leading
    let onBrowse: () -> Void
    let onModel: () -> Void
    let onSent: (String) -> Void

    @State private var keyboardUp = false

    var body: some View {
        VStack(alignment: .leading, spacing: Self.titleGap) {
            Text("New thread")
                .font(.system(size: 26, weight: .bold))
                .tracking(-0.65)
                .foregroundStyle(CometTheme.fg)
                .padding(.horizontal, 10)
            NewThreadCard(store: store, covered: covered, listBelow: !keyboardUp, onBrowse: onBrowse, onModel: onModel, onSent: onSent)
        }
        .frame(maxWidth: Self.width)
        .padding(.horizontal, 14)
        .padding(.top, keyboardUp ? 0 : Self.top)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: keyboardUp ? .bottom : .top)
        .onGeometryChange(for: Bool.self) { $0.safeAreaInsets.bottom > Self.keyboardInset } action: { up in
            withAnimation(.snappy(duration: 0.3)) { keyboardUp = up }
        }
        .overlay(alignment: .topLeading) {
            ShowSidebarButton(leading: leading, attention: store.otherAttention(excluding: nil))
        }
        .background(CometTheme.ground.ignoresSafeArea())
    }
}
