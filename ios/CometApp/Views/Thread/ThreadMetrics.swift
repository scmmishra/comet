import SwiftUI

enum ThreadMetrics {
    static let inset: CGFloat = 16
    static let bodySize: CGFloat = 16
    static let bodyTracking: CGFloat = -0.18
    static let bodyLineSpacing: CGFloat = 4.5
    static let stepSize: CGFloat = 14
    static let codeSize: CGFloat = 12.5
    static let summarizedOpacity = 0.5
}

// How the thread sits in its column. The phone runs it edge to edge. The wide layout keeps the text at the mock's
// measure of 616 pt, centred, and code, diffs and tables leave the text by `ThreadMetrics.inset` on each side with
// rounded edges. The composer is as wide as those blocks.
enum ThreadColumn {
    case full
    case measured

    private static let measuredInset: CGFloat = 32
    private static let measure: CGFloat = 616
    private static let composerInset: CGFloat = 24
    private static let blockRadius: CGFloat = 14
    private static let bubbleShare: CGFloat = 0.78

    init(wide: Bool) {
        self = wide ? .measured : .full
    }

    var inset: CGFloat {
        self == .full ? ThreadMetrics.inset : Self.measuredInset
    }

    var lineWidth: CGFloat {
        self == .full ? .infinity : Self.measure + Self.measuredInset * 2
    }

    var composerInset: CGFloat {
        self == .full ? 10 : Self.composerInset
    }

    var composerWidth: CGFloat {
        self == .full ? .infinity : Self.measure + ThreadMetrics.inset * 2
    }

    // The phone's bubble takes a share of the screen. At the measure it takes the mock's share of the text's width.
    var bubbleWidth: CGFloat? {
        self == .full ? nil : Self.measure * Self.bubbleShare
    }

    var blockRadius: CGFloat? {
        self == .full ? nil : Self.blockRadius
    }
}

extension EnvironmentValues {
    // Set by the wide layout for everything in its columns.
    @Entry var wideLayout = false
}

extension View {
    // One line of the thread. It spans its column, so a scroll to it at any anchor leaves x where it is, and holds its
    // content at the column's measure in the middle.
    func threadLine() -> some View {
        modifier(ThreadLineFrame())
    }

    func composerColumn() -> some View {
        modifier(ComposerColumnFrame())
    }
}

private struct ThreadLineFrame: ViewModifier {
    @Environment(\.wideLayout) private var wide

    func body(content: Content) -> some View {
        let column = ThreadColumn(wide: wide)
        content
            .padding(.horizontal, column.inset)
            .frame(maxWidth: column.lineWidth, alignment: .leading)
            .frame(maxWidth: .infinity)
    }
}

private struct ComposerColumnFrame: ViewModifier {
    @Environment(\.wideLayout) private var wide

    func body(content: Content) -> some View {
        let column = ThreadColumn(wide: wide)
        content
            .frame(maxWidth: column.composerWidth)
            .padding(.horizontal, column.composerInset)
    }
}
