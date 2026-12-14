import SwiftUI

// A block that runs edge to edge under the thread's text, with hairlines above and below: code, diffs and tables.
struct EdgeBlock<Header: View, Content: View>: View {
    @ViewBuilder let header: Header
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CometTheme.code)
        .overlay(alignment: .top) { Hairline() }
        .overlay(alignment: .bottom) { Hairline() }
        .padding(.horizontal, -ThreadMetrics.inset)
    }
}

// Lines wider than the screen scroll sideways, and fade at the right edge so the cut reads as more. Shorter content
// still fills the width, so row backgrounds and hairlines reach the edge.
struct OverflowFade<Content: View>: View {
    @ViewBuilder let content: Content
    @State private var overflows = false
    @State private var width: CGFloat = 0

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            content
                .frame(minWidth: width, alignment: .leading)
        }
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentSize.width > geometry.containerSize.width + geometry.contentOffset.x + 1
        } action: { _, overflowing in
            overflows = overflowing
        }
        .mask {
            LinearGradient(stops: [.init(color: .black, location: overflows ? 0.88 : 1), .init(color: overflows ? .clear : .black, location: 1)], startPoint: .leading, endPoint: .trailing)
        }
    }
}

struct Hairline: View {
    var body: some View {
        Rectangle().fill(CometTheme.separator).frame(height: 0.5)
    }
}
