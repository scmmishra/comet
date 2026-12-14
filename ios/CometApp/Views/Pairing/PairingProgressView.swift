import SwiftUI

struct PairingProgressView: View {
    let title: String
    let detail: String
    var code: String?
    let status: String
    let onCancel: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            MacHero(title: title) {
                Text(detail)
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 8)
            .padding(.top, 28)
            if let code {
                Text(code)
                    .font(.system(size: 44, weight: .semibold, design: .monospaced))
                    .tracking(2.6)
                    .monospacedDigit()
                    .foregroundStyle(CometTheme.fg)
                    .padding(.top, 26)
                    .accessibilityLabel("Code \(code)")
            }
            HStack(spacing: 8) {
                Spinner()
                Text(status)
                    .font(.system(size: 14))
                    .foregroundStyle(CometTheme.fg2)
            }
            .padding(.top, 22)
            .padding(.bottom, 22)
            Button("Cancel", action: onCancel)
                .buttonStyle(CapsuleButtonStyle(kind: .secondary, fill: true))
        }
    }
}
