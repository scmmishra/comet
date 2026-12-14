import CometKit
import SwiftUI

struct ManualPairingView: View {
    private enum Field: Hashable {
        case host, code, port, name
    }

    @Binding var form: ManualPairing
    let onPair: () -> Void
    let onClose: () -> Void
    @FocusState private var focus: Field?

    var body: some View {
        VStack(spacing: 8) {
            ZStack {
                Text("Pair with a Code")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                HStack {
                    Spacer()
                    GlassCircleButton(systemImage: "xmark", label: "Close", size: 32, iconSize: 14, action: onClose)
                }
            }
            .padding(.top, 14)
            .padding(.bottom, 10)
            field("Host", .host, text: $form.host, prompt: "Mac name or IP", keyboard: .URL)
            field("Code", .code, text: $form.code, prompt: "ABCD-1234", capitalization: .characters)
            field("Port", .port, text: $form.port, prompt: String(CometProtocol.defaultPort), keyboard: .numberPad)
            field("Name", .name, text: $form.deviceName, prompt: "This iPhone", capitalization: .words)
            Text(note)
                .font(.system(size: 13))
                .foregroundStyle(portIsWrong ? CometTheme.red : CometTheme.fg3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.bottom, 10)
            Button("Pair", action: pair)
                .buttonStyle(CapsuleButtonStyle(fill: true))
                .disabled(!form.isReady)
        }
        .onAppear { focus = .host }
    }

    private var portIsWrong: Bool { !form.port.isEmpty && form.portNumber == nil }

    private var note: String {
        portIsWrong
            ? "The port is a number from 1 to 65535. Comet uses \(CometProtocol.defaultPort) unless you changed it."
            : "The host is your Mac’s Tailscale name or IP. The code is in Comet → Settings → Devices."
    }

    private func field(_ label: String, _ field: Field, text: Binding<String>, prompt: String, keyboard: UIKeyboardType = .default, capitalization: TextInputAutocapitalization = .never) -> some View {
        HStack(spacing: 10) {
            Text(label)
                .font(.system(size: 15))
                .foregroundStyle(CometTheme.fg2)
                .frame(width: 64, alignment: .leading)
            TextField(label, text: text, prompt: Text(prompt).foregroundStyle(CometTheme.fg3))
                .font(.system(size: 16.5))
                .foregroundStyle(CometTheme.fg)
                .tint(CometTheme.accent)
                .monospacedDigit()
                .focused($focus, equals: field)
                .keyboardType(keyboard)
                .textInputAutocapitalization(capitalization)
                .autocorrectionDisabled()
                .submitLabel(field == .name ? .go : .next)
                .onSubmit { advance(from: field) }
        }
        .padding(.horizontal, 16)
        .frame(height: 52)
        .background(CometTheme.card2, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .contentShape(Rectangle())
        .onTapGesture { focus = field }
    }

    private func advance(from field: Field) {
        switch field {
        case .host: focus = .code
        case .code: focus = .port
        case .port: focus = .name
        case .name: pair()
        }
    }

    private func pair() {
        guard form.isReady else { return }
        focus = nil
        onPair()
    }
}
