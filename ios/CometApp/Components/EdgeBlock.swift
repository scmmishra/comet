import SwiftUI

// A block that leaves the thread's text on both sides: code, diffs and tables. On the phone it runs edge to edge,
// with hairlines above and below. At the wide layout's measure it keeps a rounded edge.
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
        .blockEdges()
        .padding(.horizontal, -ThreadMetrics.inset)
    }
}

extension View {
    // Hairlines above and below on the phone, and a rounded edge at the wide layout's measure.
    func blockEdges() -> some View {
        modifier(BlockEdges())
    }
}

private struct BlockEdges: ViewModifier {
    @Environment(\.wideLayout) private var wide

    func body(content: Content) -> some View {
        if let radius = ThreadColumn(wide: wide).blockRadius {
            let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
            content
                .clipShape(shape)
                .overlay { shape.strokeBorder(CometTheme.separator, lineWidth: 0.5) }
        } else {
            content
                .overlay(alignment: .top) { Hairline() }
                .overlay(alignment: .bottom) { Hairline() }
        }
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
