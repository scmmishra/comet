import CometKit
import SwiftUI

struct ErrorBlock: View {
    let message: String

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
                .cometFont(15, weight: .medium)
                .foregroundStyle(CometTheme.red)
            VStack(alignment: .leading, spacing: 2) {
                Text("The turn failed")
                    .cometFont(14.5, weight: .semibold)
                    .foregroundStyle(CometTheme.fg)
                FindableText(BareLinks.attributed(message))
                    .cometFont(14.5)
                    .foregroundStyle(CometTheme.fg2)
                    .tint(CometTheme.accent)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(CometTheme.red.opacity(0.11), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .padding(.vertical, 8)
    }
}
