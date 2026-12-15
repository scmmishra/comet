import CometKit
import SwiftUI

// The thread's header holds this button when a thread is open. Without one, it floats where the header's would be.
struct ShowSidebarButton: View {
    let leading: ThreadHeader.Leading
    let attention: Attention?

    var body: some View {
        if case .sidebar(let action, let marked) = leading {
            GlassCircleButton(systemImage: "sidebar.left", label: "Show Sidebar", action: action)
                .overlay(alignment: .topTrailing) {
                    if marked, let attention {
                        AttentionDot(attention: attention).offset(x: 2, y: -2)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.top, 4)
                .followsColumnEdge(.leading)
        }
    }
}
