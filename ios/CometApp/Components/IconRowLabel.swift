import SwiftUI

struct IconRowLabel: View {
    let systemImage: String
    let tint: Color
    let title: String
    var value: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: systemImage)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(.white)
                .frame(width: 30, height: 30)
                .background(tint, in: RoundedRectangle(cornerRadius: 8.5, style: .continuous))
            Text(title)
                .font(.system(size: 16))
                .foregroundStyle(CometTheme.fg)
            Spacer(minLength: 12)
            if let value {
                Text(value)
                    .font(.system(size: 16))
                    .foregroundStyle(CometTheme.fg2)
                    .monospacedDigit()
                    .lineLimit(1)
            }
        }
    }
}
