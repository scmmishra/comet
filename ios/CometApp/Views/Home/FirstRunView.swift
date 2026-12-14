import SwiftUI

struct FirstRunView: View {
    let onScan: () -> Void
    let onEnterCode: () -> Void
    let onPreview: () -> Void

    private static let steps: [LocalizedStringKey] = [
        "Open **Comet → Settings → Devices** on your Mac.",
        "Turn on **Allow my other devices**.",
        "Scan the QR code it shows. Both devices need Tailscale.",
    ]

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 4) {
                CometMarkView(size: 68)
                    .shadow(color: .black.opacity(0.35), radius: 15, y: 14)
                Text("Connect to your Mac")
                    .font(.system(size: 22, weight: .bold))
                    .tracking(-0.55)
                    .foregroundStyle(CometTheme.fg)
                    .padding(.top, 12)
                Text("Comet on iPhone shows the threads that run on your Mac.")
                    .font(.system(size: 15))
                    .foregroundStyle(CometTheme.fg2)
                    .multilineTextAlignment(.center)
            }

            VStack(alignment: .leading, spacing: 14) {
                ForEach(Array(Self.steps.enumerated()), id: \.offset) { index, step in
                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                        Text("\(index + 1)")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(CometTheme.fg2)
                            .frame(width: 24, height: 24)
                            .background(CometTheme.fill2, in: Circle())
                            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                        Text(step)
                            .font(.system(size: 15.5))
                            .foregroundStyle(CometTheme.fg)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 26)
            .padding(.bottom, 30)

            Button(action: onScan) {
                Label("Scan QR Code", systemImage: "qrcode")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(CapsuleButtonStyle())

            Button("Enter Code Manually", action: onEnterCode)
                .font(.system(size: 15, weight: .medium))
                .foregroundStyle(CometTheme.accent)
                .frame(height: 40)
                .padding(.top, 6)

            Button("Preview with Demo Data", action: onPreview)
                .buttonStyle(CapsuleButtonStyle(kind: .quiet))
        }
        .padding(.horizontal, 28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.home.ignoresSafeArea())
    }
}
