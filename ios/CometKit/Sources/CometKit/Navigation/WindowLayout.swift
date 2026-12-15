import Foundation

// The iPad mocks draw Split View at about half the screen (592 pt) in the phone layout, and an iPad in portrait (834 pt)
// with the sidebar. The wide layout starts between the two, below the narrowest iPad in portrait, the mini at 744 pt.
// The sidebar stays beside the thread from the mock's Stage Manager window of 880 pt, and slides over it below that.
//
// Space details take a third column, beside the sidebar and the thread, in the mock's landscape frames at 1194 pt, where
// the thread keeps 510 pt. In its Stage Manager window of 880 pt and in portrait, they slide over the thread. The column
// starts at 1100 pt: above the largest iPad in portrait, 1032 pt, and below the narrowest in landscape, the mini at
// 1133 pt, where the thread keeps 449 pt.
public enum WindowLayout: Equatable, Sendable {
    case phone
    case wide(docked: Bool, spaceColumn: Bool)

    public static let wideWidth: CGFloat = 700
    public static let dockedWidth: CGFloat = 880
    public static let spaceColumnWidth: CGFloat = 1_100

    public init(isPhone: Bool, regularWidth: Bool, width: CGFloat) {
        if isPhone || !regularWidth || width < Self.wideWidth {
            self = .phone
        } else {
            self = .wide(docked: width >= Self.dockedWidth, spaceColumn: width >= Self.spaceColumnWidth)
        }
    }
}
