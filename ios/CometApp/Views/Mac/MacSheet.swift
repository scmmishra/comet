import CometKit
import SwiftUI

// The paired Mac. Pairing choices never show here: a Mac that is paired is unpaired first. The phone shows it in a
// sheet. The wide layout shows it in a popover under the Mac's name.
struct MacSheet: View {
    enum Presentation {
        case sheet
        case popover
    }

    private static let popoverWidth: CGFloat = 340

    @Environment(\.dismiss) private var dismiss
    @Bindable var store: CometStore
    var presentation = Presentation.sheet
    @State private var confirming = false
    @State private var height: CGFloat = 400

    var body: some View {
        switch presentation {
        case .sheet:
            content
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
                .frame(maxHeight: .infinity, alignment: .top)
                .background(CometTheme.sheet)
                .presentationDetents([.height(height)])
                .presentationDragIndicator(.visible)
                .presentationCornerRadius(34)
        case .popover:
            content
                .environment(\.sheetGroupFill, CometTheme.fill)
                .frame(width: Self.popoverWidth)
                .fixedSize(horizontal: false, vertical: true)
                .presentationCompactAdaptation(.popover)
        }
    }

    private var content: some View {
        VStack(spacing: 14) {
            if let mac = store.connectionState.pairedMac {
                MacHero(title: mac.hostname) {
                    ConnectionStatusLine(
                        connection: store.connectionState,
                        connectedLabel: connectedLabel,
                        size: 14.5
                    )
                }
                .padding(.top, 26)
                .padding(.bottom, 8)
                SheetGroup {
                    row("Address", mac.displayHost, divided: false)
                    if let version = store.coreVersion {
                        row("Comet", version, divided: true)
                    }
                }
                if store.demoShown {
                    Text("This is demo data. No Mac is connected.")
                        .cometFont(14)
                        .foregroundStyle(CometTheme.fg3)
                        .padding(.top, 4)
                } else {
                    SheetGroup {
                        Button("Unpair This Mac", role: .destructive) { confirming = true }
                            .cometFont(16)
                            .foregroundStyle(CometTheme.red)
                            .frame(maxWidth: .infinity, minHeight: 50)
                            .contentShape(Rectangle())
                            .buttonStyle(.plain)
                    }
                }
            } else {
                MacHero(title: "No Mac Paired") {
                    Text("Pair from Comet on your Mac to see your threads here.")
                        .cometFont(14.5)
                        .foregroundStyle(CometTheme.fg2)
                        .multilineTextAlignment(.center)
                }
                .padding(.top, 26)
                .padding(.bottom, 12)
            }
        }
        .padding(.horizontal, 16)
        .padding(.bottom, 20)
        .alert("Unpair This Mac?", isPresented: $confirming) {
            Button("Cancel", role: .cancel) {}
            Button("Unpair", role: .destructive) {
                dismiss()
                store.unpair()
            }
        } message: {
            Text("This device stops seeing its threads. To use it again, pair it from Comet on the Mac.")
        }
        .onChange(of: store.connectionState.pairedMac == nil) { _, gone in
            if gone { dismiss() }
        }
    }

    private var connectedLabel: String {
        store.demoShown ? "Demo" : "Connected over Tailscale"
    }

    private func row(_ title: String, _ value: String, divided: Bool) -> some View {
        HStack(spacing: 12) {
            Text(title)
                .foregroundStyle(CometTheme.fg)
            Spacer(minLength: 12)
            Text(value)
                .foregroundStyle(CometTheme.fg2)
                .monospacedDigit()
                .lineLimit(1)
                .truncationMode(.middle)
                .textSelection(.enabled)
        }
        .cometFont(16)
        .padding(.horizontal, 16)
        .frame(minHeight: 50)
        .overlay(alignment: .top) {
            if divided { Hairline().padding(.leading, 16) }
        }
    }
}
