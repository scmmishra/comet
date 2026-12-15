import CometKit
import SwiftUI

// Marks the button that leads to the thread list while another thread needs the user or has news.
struct AttentionDot: View {
    let attention: Attention

    var body: some View {
        Circle()
            .fill(attention == .needsYou ? CometTheme.amber : CometTheme.accent)
            .frame(width: 11, height: 11)
            .padding(2)
            .background(CometTheme.ground, in: Circle())
            .allowsHitTesting(false)
    }
}
