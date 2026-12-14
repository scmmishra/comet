import SwiftUI

// The top of the Mac sheet and of each pairing step: the laptop, a title, and a line under it.
struct MacHero<Detail: View>: View {
    let title: String
    @ViewBuilder let detail: Detail

    var body: some View {
        VStack(spacing: 4) {
            Image(systemName: "laptopcomputer")
                .font(.system(size: 28, weight: .regular))
                .foregroundStyle(CometTheme.fg)
                .frame(width: 60, height: 60)
                .background(CometTheme.fill2, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                .accessibilityHidden(true)
            Text(title)
                .font(.system(size: 22, weight: .bold))
                .tracking(-0.55)
                .foregroundStyle(CometTheme.fg)
                .lineLimit(2)
                .padding(.top, 12)
            detail
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
    }
}
