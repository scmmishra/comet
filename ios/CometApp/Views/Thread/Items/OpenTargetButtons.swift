import CometKit
import SwiftUI

// Opens what the agent opened on the Mac. It never opens by itself, since the user may be reading.
struct OpenTargetButtons: View {
    @Environment(\.openTarget) private var openTarget
    let targets: [OpenTarget]

    var body: some View {
        if let openTarget {
            WrapLayout(spacing: 8) {
                ForEach(targets, id: \.self) { target in
                    Button { openTarget(target) } label: {
                        Label(target.label, systemImage: icon(target))
                            .lineLimit(1)
                    }
                    .buttonStyle(MiniButtonStyle())
                    .hoverEffect(.highlight)
                }
            }
            .padding(.vertical, 4)
        }
    }

    private func icon(_ target: OpenTarget) -> String {
        switch target {
        case .file: "doc.text"
        case .review: "plus.forwardslash.minus"
        case .terminal: "terminal"
        }
    }
}
