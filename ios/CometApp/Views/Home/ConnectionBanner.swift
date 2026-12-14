import SwiftUI

struct ConnectionBanner: View {
    let title: String
    let message: String
    let actionLabel: String
    var primary = false
    let action: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 1) {
                Text(title)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                Text(message)
                    .font(.system(size: 13.5))
                    .foregroundStyle(CometTheme.fg2)
            }
            Spacer(minLength: 8)
            Button(actionLabel, action: action)
                .buttonStyle(MiniButtonStyle(primary: primary))
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(CometTheme.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .padding(.horizontal, 14)
        .padding(.top, 14)
    }
}
