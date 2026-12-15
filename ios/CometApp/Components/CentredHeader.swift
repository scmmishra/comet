import SwiftUI

// The wide layout's header: buttons at both edges, and a title pill that fits its text in the middle. The title stops at
// the mock's 460 pt and keeps clear of the wider edge, so it stays in the middle of the header.
struct CentredHeader<Leading: View, Title: View, Trailing: View>: View {
    static var titleWidth: CGFloat { 460 }

    // The width the wider edge's buttons take, with the gap before the title.
    let sides: CGFloat
    @ViewBuilder let leading: Leading
    @ViewBuilder let title: Title
    @ViewBuilder let trailing: Trailing

    var body: some View {
        ZStack {
            HStack(spacing: 0) {
                leading.followsColumnEdge(.leading)
                Spacer(minLength: 0)
                trailing.followsColumnEdge(.trailing)
            }
            title
                .frame(maxWidth: Self.titleWidth)
                .padding(.horizontal, sides)
        }
    }
}

// How far each edge of the wide layout's detail column sits from where its content is drawn, while the column slides
// to a new width. The column lays out once at its new width and moves by its middle, so the buttons at its edges move
// by the rest, and stay on the column's edges.
struct ColumnEdgeShift: Equatable {
    var leading: CGFloat = 0
    var trailing: CGFloat = 0
}

extension EnvironmentValues {
    @Entry var columnEdgeShift = ColumnEdgeShift()
}

extension View {
    func followsColumnEdge(_ edge: HorizontalEdge) -> some View {
        modifier(FollowColumnEdge(edge: edge))
    }
}

// Only this modifier reads the shift, so a frame of the slide redraws the edge's buttons and nothing else.
private struct FollowColumnEdge: ViewModifier {
    let edge: HorizontalEdge
    @Environment(\.columnEdgeShift) private var shift

    func body(content: Content) -> some View {
        content.offset(x: edge == .leading ? shift.leading : shift.trailing)
    }
}
