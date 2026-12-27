import CometKit
import SwiftUI

struct ToastView: View {
    let kind: StoreNotice.Kind
    let message: String

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: mark.symbol)
                .cometFont(15, weight: .semibold)
                .foregroundStyle(mark.color)
            Text(message)
                .cometFont(14.5, weight: .medium)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(kind == .error ? 3 : 1)
        }
        .padding(.leading, 12)
        .padding(.trailing, 16)
        .padding(.vertical, 10)
        .frame(minHeight: 40)
        .cometGlass(in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .combine)
    }

    private var mark: (symbol: String, color: Color) {
        switch kind {
        case .success: ("checkmark", CometTheme.green)
        case .info: ("info.circle", CometTheme.fg2)
        case .error: ("exclamationmark.circle.fill", CometTheme.red)
        }
    }
}
