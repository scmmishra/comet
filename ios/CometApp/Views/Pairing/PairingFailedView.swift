import SwiftUI

struct PairingFailedView: View {
    let reason: String
    let onRetry: () -> Void
    let onScan: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            MacHero(title: "Couldn’t pair with your Mac") {
                Text(reason)
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
                    .lineLimit(4)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .overlay(alignment: .top) {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.system(size: 20))
                    .foregroundStyle(.white, CometTheme.red)
                    .offset(x: 28, y: -6)
            }
            .padding(.horizontal, 8)
            .padding(.top, 28)
            .padding(.bottom, 26)
            Button("Try Again", action: onRetry)
                .buttonStyle(CapsuleButtonStyle(fill: true))
            Button("Scan QR Code", action: onScan)
                .buttonStyle(CapsuleButtonStyle(kind: .quiet))
                .padding(.top, 6)
        }
    }
}
