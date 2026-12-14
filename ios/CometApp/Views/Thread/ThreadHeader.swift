import CometKit
import SwiftUI

struct ThreadHeader: View {
    let title: String
    let subtitle: String
    let running: Int
    let attention: Attention?
    let busy: Bool
    let onBack: () -> Void
    let onDetails: () -> Void
    let onStop: () -> Void
    let onClear: () -> Void

    var body: some View {
        GlassEffectContainer(spacing: 10) {
            HStack(spacing: 10) {
                GlassCircleButton(systemImage: "chevron.left", label: backLabel, action: onBack)
                Button(action: onDetails) {
                    HeaderTitle(title: title, subtitle: subtitle, running: running)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: .capsule)
                .accessibilityHint("Shows the project's details")
                Menu {
                    Button("Project Details", systemImage: "info.circle", action: onDetails)
                    Divider()
                    if busy {
                        Button("Stop Agent", systemImage: "stop.circle", role: .destructive, action: onStop)
                    }
                    Button("Clear Thread", systemImage: "trash", role: .destructive, action: onClear)
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 19, weight: .medium))
                        .foregroundStyle(CometTheme.fg)
                        .frame(width: 44, height: 44)
                        .contentShape(Circle())
                }
                .glassEffect(.regular.interactive(), in: .circle)
                .accessibilityLabel("Thread Actions")
            }
            .padding(.horizontal, 14)
            .padding(.top, 4)
            .padding(.bottom, 8)
        }
        // The container draws its glass above its children's overlays, so the dot sits outside it.
        .overlay(alignment: .topLeading) {
            if let attention {
                Circle()
                    .fill(attention == .needsYou ? CometTheme.amber : CometTheme.accent)
                    .frame(width: 11, height: 11)
                    .padding(2)
                    .background(CometTheme.ground, in: Circle())
                    .offset(x: 14 + 44 - 13, y: 4 - 2)
                    .allowsHitTesting(false)
            }
        }
    }

    private var backLabel: String {
        switch attention {
        case .needsYou: "Threads, one needs you"
        case .unread: "Threads, one is unread"
        case nil: "Threads"
        }
    }
}
