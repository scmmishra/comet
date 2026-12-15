import SwiftUI

extension View {
    // The system's glass lets the rows under a popover read through its text, so a popover gets a mostly solid fill.
    func popoverSurface() -> some View {
        presentationBackground {
            Rectangle().fill(.regularMaterial)
            Rectangle().fill(CometTheme.menu)
        }
    }
}
