import CometKit
import SwiftUI

struct ToastView: View {
    let kind: StoreNotice.Kind
    let message: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: kind == .error ? "exclamationmark.circle.fill" : "checkmark")
                .cometFont(15, weight: .semibold)
                .foregroundStyle(kind == .error ? CometTheme.red : CometTheme.green)
            Text(message)
                .cometFont(14.5, weight: .medium)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(kind == .error ? 3 : 1)
        }
        .padding(.leading, 12)
        .padding(.trailing, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 40)
        .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .combine)
    }
}
